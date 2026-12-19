#!/usr/bin/env node
/**
 * scripts/test_r94_tech_verdict_fix.js — 第 94 条「震荡误判复核」修复守卫（P1–P17）
 * 零网络：全部手造 fixture / 进程内 mock；不调用业务模型、不读写 data/。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const PA = require(path.join(ROOT, 'lib/priceAction'));
const { finalizedBars } = require(path.join(ROOT, 'lib/zoneValidity'));

let pass = 0;
const fails = [];
function check(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fails.push(name + ' :: ' + (e && e.message ? e.message : e)); console.log('  ✗ ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}
async function checkAsync(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fails.push(name + ' :: ' + (e && e.message ? e.message : e)); console.log('  ✗ ' + name + ' :: ' + (e && e.message ? e.message : e)); }
}

// ---------- fixture helpers ----------
function monthBars(n, close = 10) {
  // 生成连续 n 个月、每月一根的日K（足够 calcLongTerm 的 resample）
  const out = [];
  let y = 2020, m = 1;
  for (let i = 0; i < n; i++) {
    out.push({ date: `${y}-${String(m).padStart(2, '0')}-15`, open: close, high: close, low: close, close, volume: 100 });
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}
function weekdayBars(count, endDate = '2026-12-18', close = 10) {
  const end = new Date(endDate + 'T12:00:00+08:00');
  const arr = [];
  const d = new Date(end);
  while (arr.length < count) {
    const wd = d.getDay();
    if (wd >= 1 && wd <= 5) {
      const y = d.getFullYear(), mo = String(d.getMonth() + 1).padStart(2, '0'), da = String(d.getDate()).padStart(2, '0');
      const c = close + (count - arr.length) * 0.01;
      arr.push({ date: `${y}-${mo}-${da}`, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1000 });
    }
    d.setDate(d.getDate() - 1);
  }
  arr.reverse();
  return arr;
}
function makeSMAArrays(len, ma250, ma120) {
  const fill = (v) => Array.from({ length: len }, (_, i) => (typeof v === 'function' ? v(i) : v));
  return { ma250: fill(ma250), ma120: fill(ma120 == null ? 10 : ma120) };
}
function macdArrays(len, curDif, curDea, prevDif, prevDea, opts = {}) {
  const dif = new Array(len).fill(opts.fillDif == null ? 0 : opts.fillDif);
  const sig = new Array(len).fill(opts.fillSig == null ? 0 : opts.fillSig);
  const t = len - 1;
  dif[t] = curDif; sig[t] = curDea;
  if (prevDif !== undefined) { dif[t - 1] = prevDif; sig[t - 1] = prevDea; }
  return { dif, signal: sig, histogram: sig.map((v, i) => (dif[i] - v) * 2) };
}

// 用 vm 载入 priceAction 源码并替换外部依赖：可精确控制 SMA/MACD/swingPoints，行为仍是同一份源码
function loadPAWithStubs(cfg = {}) {
  let src = fs.readFileSync(path.join(ROOT, 'lib/priceAction.js'), 'utf8');
  if (cfg.swingFn) {
    src = src.replace('const sw = swingPoints(monthlyRecent, 2);', 'const sw = __swing(monthlyRecent, 2);');
  }
  const smaStub = (closes, period) => {
    if (cfg.sma) return cfg.sma(closes, period);
    if (period === 250) return cfg.ma250 || closes.map(() => closes[closes.length - 1]);
    if (period === 120) return cfg.ma120 || closes.map(() => closes[closes.length - 1]);
    return closes.map(() => closes[closes.length - 1]);
  };
  const macdStub = (closes) => {
    if (typeof cfg.macd === 'function') return cfg.macd(closes);
    if (cfg.macd) return cfg.macd;
    return null;
  };
  const sandbox = {
    console,
    __swing: cfg.swingFn || (() => ({ highs: [], lows: [] })),
    require: (p) => {
      if (p === './analysis') return { SMA: smaStub, MACD: macdStub, findSupportResistance: () => ({ resistance: [], support: [] }) };
      if (p === './capitalFlow') return { computeVolumeIndicators: () => ({ indicators: {}, volumeProfile: null }) };
      if (p === './zoneValidity') return { assessZones: () => ({ resistances: [], supports: [] }), erodeZones: x => x, finalizedBars: arr => arr };
      if (p === './zoneMethods') return { buildCandidates: () => ({ candidates: [], atr: 1, skipped: [] }) };
      if (p === './zoneResonance') return { mergeResonance: () => ({ resistanceBands: [], supportBands: [], stats: {} }), INVALID_BUFFER_ATR: 0.3, MIN_KEEP_ATR: 0.2 };
      return {};
    },
    module: { exports: {} },
    exports: {},
  };
  sandbox.module.exports = sandbox.exports;
  vm.runInNewContext(
    src + '\n;this.__api = { calcLongTerm, calcShortTerm, classifyShortState, calcCoordination, MATRIX, verdictSignal, calcProbability };',
    sandbox,
    { filename: 'priceAction.js' }
  );
  return sandbox.__api;
}

// ============================================================
console.log('\n[F1-1 / A12] 已收盘 bar、meta、盘中不落当日');
check('A12(1) finalizedBars 第二参必须传 Date：10:30 丢当日、15:06 保留', () => {
  const bars = [
    { date: '2026-12-16', close: 10 },
    { date: '2026-12-17', close: 11 },
    { date: '2026-12-18', close: 12 },
  ];
  const a = finalizedBars(bars, new Date('2026-12-18T10:30:00+08:00'));
  const b = finalizedBars(bars, new Date('2026-12-18T15:06:00+08:00'));
  assert.strictEqual(a.length, 2, '盘中应丢弃当日 bar');
  assert.strictEqual(b.length, 3, '收盘后应保留当日 bar');
});
check('A12 meta 字段：asOf/intradayDropped/dataSource/monthlyBars/dailyBars/monthlyMinBars', () => {
  const daily = monthBars(65, 10);
  const res = PA.analyzePriceAction(daily, null);
  assert.ok(res && !res.error, 'analyze 不应报错');
  const m = res.meta;
  assert.strictEqual(m.dailyBars, 65);
  assert.strictEqual(m.monthlyBars, 65);
  assert.strictEqual(m.monthlyMinBars, 60);
  assert.strictEqual(m.asOf, '2025-05-15');
  assert.ok('intradayDropped' in m && 'dataSource' in m);
  assert.strictEqual(res.longTerm.monthlyMinBars, 60);
  assert.ok('monthlyBars' in res.longTerm && 'asOf' in res.longTerm);
});

// ============================================================
console.log('\n[F1-2 / A11] 月线最小样本 60');
check('A11(1) 59 根月线 → available=false + reason；60 根 → available=true', () => {
  const cfg59 = makeSMAArrays(59, 10);
  const api59 = loadPAWithStubs({ ...cfg59, macd: macdArrays(59, 2, 1, -2, -1) });
  const lt59 = api59.calcLongTerm(monthBars(59, 10), null);
  assert.strictEqual(lt59.monthlyMacd.available, false);
  assert.ok(/月线不足60根（实际59根）/.test(lt59.monthlyMacd.reason), 'reason 应含实际根数：' + lt59.monthlyMacd.reason);
  assert.strictEqual(lt59.monthlyMacd.score, 0);
  assert.ok(lt59.evidence.some(s => /月线数据不足60根/.test(s)), 'evidence 应说明不足60根');

  const cfg60 = makeSMAArrays(60, 10);
  let called = 0;
  const api60 = loadPAWithStubs({ ...cfg60, macd: () => { called++; return macdArrays(60, 2, 1, -2, -1); } });
  const lt60 = api60.calcLongTerm(monthBars(60, 10), null);
  assert.strictEqual(called, 1);
  assert.strictEqual(lt60.monthlyMacd.available, true);
  assert.strictEqual(lt60.monthlyMinBars, 60);
});
check('A11(4) meta 四字段齐：monthlyBars/dataSource/asOf/monthlyMinBars', () => {
  const daily = monthBars(65, 10);
  daily.source = 'sina';
  const res = PA.analyzePriceAction(daily, null);
  assert.ok(res.meta.monthlyBars >= 60 && res.meta.asOf && res.meta.dataSource === 'sina' && res.meta.monthlyMinBars === 60);
});
check('A11(2) charts.macd 同阈值：不足60根为 null，60根可用', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib/priceAction.js'), 'utf8');
  assert.ok(!/monthlyCloses\.length >= 35/.test(src), '不得残留 35 根阈值');
  const m = src.match(/const macd = monthlyCloses\.length >= MONTHLY_MIN_BARS/g) || [];
  assert.ok(m.length >= 2, 'calcLongTerm 与 charts 两处均应使用 MONTHLY_MIN_BARS');
});

// ============================================================
console.log('\n[F2-1/F2-2/A4] 缠绕扣分 0.5 + 阈值 ±1.0');
check('A1 winding=true，其余分 +2 → 上行（1.5），不再被硬压成震荡', () => {
  const len = 40;
  const ma250 = Array.from({ length: len }, () => 9);
  // 构造 4 次有效穿越：9→11→9→11→8.5(ref t-20=19)→9
  for (let i = 0; i < len; i++) {
    if (i >= 5 && i <= 9) ma250[i] = 11;
    else if (i >= 10 && i <= 14) ma250[i] = 9;
    else if (i >= 15 && i <= 18) ma250[i] = 11;
    else if (i === 19) ma250[i] = 8.5;
    else if (i >= 20) ma250[i] = 9;
  }
  const api = loadPAWithStubs({ ma250, swingFn: () => ({ highs: [], lows: [] }) });
  const lt = api.calcLongTerm(monthBars(len, 10), null);
  assert.strictEqual(lt.winding, true, 'winding 应为 true');
  assert.strictEqual(lt.windingPenalty, 0.5);
  assert.strictEqual(lt.components.winding, -0.5);
  assert.strictEqual(lt.components.slope, 1);
  assert.strictEqual(lt.components.position, 1);
  assert.strictEqual(lt.score, 1.5);
  assert.strictEqual(lt.verdict, '上行');
  assert.ok(lt.evidence.some(s => /缠绕/.test(s) && /score=\+?1\.5/.test(s)), '缠绕证据应写扣分后 score');
});
check('A1 winding=true，其余分 -2 → 下行（-2.5）', () => {
  const len = 40;
  const ma250 = Array.from({ length: len }, () => 11);
  for (let i = 0; i < len; i++) {
    if (i >= 5 && i <= 9) ma250[i] = 9;
    else if (i >= 10 && i <= 14) ma250[i] = 11;
    else if (i >= 15 && i <= 18) ma250[i] = 9;
    else if (i === 19) ma250[i] = 11.5;
    else if (i >= 20) ma250[i] = 11;
  }
  const api = loadPAWithStubs({ ma250, swingFn: () => ({ highs: [], lows: [] }) });
  const lt = api.calcLongTerm(monthBars(len, 10), null);
  assert.strictEqual(lt.winding, true);
  assert.strictEqual(lt.score, -2.5);
  assert.strictEqual(lt.verdict, '下行');
});
check('A4 边界：-1.0→下行、-0.5→震荡、0→震荡、0.5→震荡、1.0→上行', () => {
  const empty = () => ({ highs: [], lows: [] });
  // +1.0：仅位置 +1（ma250=9.5, ref 相同 → slope 0）
  let api = loadPAWithStubs({ ma250: Array(40).fill(9.5), swingFn: empty });
  let lt = api.calcLongTerm(monthBars(40, 10), null);
  assert.strictEqual(lt.score, 1); assert.strictEqual(lt.verdict, '上行');
  assert.ok(/score=\+1\.0 ≥ \+1\.0 → 上行/.test(lt.verdictReason), lt.verdictReason);
  // -1.0
  api = loadPAWithStubs({ ma250: Array(40).fill(10.5), swingFn: empty });
  lt = api.calcLongTerm(monthBars(40, 10), null);
  assert.strictEqual(lt.score, -1); assert.strictEqual(lt.verdict, '下行');
  // 0
  api = loadPAWithStubs({ ma250: Array(40).fill(10.05), swingFn: empty });
  lt = api.calcLongTerm(monthBars(40, 10), null);
  assert.strictEqual(lt.score, 0); assert.strictEqual(lt.verdict, '震荡');
  // +0.5（月线跨零轴 + 下方金叉 +0.5）
  api = loadPAWithStubs({ ma250: Array(65).fill(10.05), swingFn: empty, macd: macdArrays(65, 0.5, -0.5, -2, -1) });
  lt = api.calcLongTerm(monthBars(65, 10), null);
  assert.strictEqual(lt.score, 0.5, JSON.stringify(lt.components));
  assert.strictEqual(lt.verdict, '震荡');
  assert.ok(/差 0\.5 到阈值/.test(lt.verdictReason), lt.verdictReason);
  // -0.5
  api = loadPAWithStubs({ ma250: Array(65).fill(10.05), swingFn: empty, macd: macdArrays(65, -0.5, 0.5, 2, 1) });
  lt = api.calcLongTerm(monthBars(65, 10), null);
  assert.strictEqual(lt.score, -0.5, JSON.stringify(lt.components));
  assert.strictEqual(lt.verdict, '震荡');
});

// ============================================================
console.log('\n[F2-3/A5] 协调矩阵 24 键');
check('A5 穷举 3×8=24 键：字段非空、up/down 一致性、震荡+down/up、无旧默认句', () => {
  const longs = ['上行', '震荡', '下行'];
  const shorts = ['pullback_shrink', 'surge_heavy', 'rebound_heavy', 'sideways_shrink', 'sideways', 'breakout_heavy', 'up', 'down'];
  const legacy = [/短期亦无突破确认/, /长期多头框架下的顺势延续/, /长期空头框架下的顺势延续/, /箱体震荡延续/];
  let n = 0;
  for (const l of longs) for (const s of shorts) {
    const m = PA._calcCoordination({ verdict: l }, {}, s);
    n++;
    assert.ok(m.scenario && m.text && typeof m.consistent === 'boolean' && m.dominant, `${l}+${s} 字段缺失`);
    if (s === 'down' && l === '震荡') {
      assert.strictEqual(m.scenario, '箱体震荡·短期走弱');
      assert.ok(m.text.includes('近5日跌≥3%，短期走弱；未跌破箱体下沿前仍按箱体震荡处理，跌破则转弱'));
      assert.strictEqual(m.consistent, false);
      assert.strictEqual(m.dominant, '短期');
      assert.ok(!/无突破确认/.test(m.text));
    }
    if (s === 'up' && l === '震荡') {
      assert.strictEqual(m.scenario, '箱体震荡·短期走强');
      assert.ok(/近5日涨≥3%/.test(m.text));
      assert.strictEqual(m.consistent, false);
    }
    if ((s === 'up' || s === 'down')) {
      const same = (l === '上行' && s === 'up') || (l === '下行' && s === 'down');
      assert.strictEqual(m.consistent, same, `${l}+${s} consistent 应为 ${same}`);
    }
    if (l === '上行' && s === 'down') assert.ok(!/顺势延续/.test(m.text));
    if (l === '下行' && s === 'up') assert.ok(!/顺势延续/.test(m.text));
    // 除明确保留的「箱体震荡延续」键外，不得落旧默认句
    if (!(l === '震荡' && s === 'sideways') && !(l === '震荡' && s === 'sideways_shrink')) {
      // sideways_shrink 文案含「箱体震荡」但是新句；只检查旧默认整句
      assert.ok(!m.text.includes('长期无单边倾向，短期亦无突破确认'), `${l}+${s} 落旧默认`);
    }
  }
  assert.strictEqual(n, 24);
});

// ============================================================
console.log('\n[F2-4/A6] classifyShortState 纳入 dirScore、四特例同号');
check('A6 fixture dirScore：+1.5→up、-1.5→down、+0.5→up、-0.5→down、0→sideways/_shrink', () => {
  const daily = Array.from({ length: 260 }, () => ({ date: '2020-01-01', close: 10 }));
  const volShrink = { indicators: { vol5Vs20: 0.5 } };
  const volNormal = { indicators: { vol5Vs20: 1.2 } };
  const lt = { verdict: '震荡' };
  assert.strictEqual(PA._classifyShortState(daily, lt, { dirScore: 1.5, volRatio: 1, pattern: '无显著形态' }, volNormal), 'up');
  assert.strictEqual(PA._classifyShortState(daily, lt, { dirScore: -1.5, volRatio: 1, pattern: '无显著形态' }, volNormal), 'down');
  assert.strictEqual(PA._classifyShortState(daily, lt, { dirScore: 0.5, volRatio: 1, pattern: '无显著形态' }, volNormal), 'up');
  assert.strictEqual(PA._classifyShortState(daily, lt, { dirScore: -0.5, volRatio: 1, pattern: '无显著形态' }, volNormal), 'down');
  const s0 = PA._classifyShortState(daily, lt, { dirScore: 0, volRatio: 1, pattern: '无显著形态' }, volShrink);
  assert.ok(s0 === 'sideways_shrink' || s0 === 'sideways');
  assert.strictEqual(PA._classifyShortState(daily, lt, { dirScore: 0, volRatio: 1, pattern: '无显著形态' }, volNormal), 'sideways');
});
check('A6 四特例保留且方向须同号；异号落回 dirScore 分支', () => {
  const daily = Array.from({ length: 260 }, () => ({ date: '2020-01-01', close: 10 }));
  // pullback_shrink：long上行 + 近5日跌>3% + 贴近长期均线 + 缩量 + dirScore<0
  daily[255].close = 10.1; daily[256].close = 10.05; daily[257].close = 10.0; daily[258].close = 9.95; daily[259].close = 9.7;
  const volShrink = { indicators: { vol5Vs20: 0.7 } };
  assert.strictEqual(PA._classifyShortState(daily, { verdict: '上行' }, { dirScore: -1, volRatio: 1, pattern: '无显著形态' }, volShrink), 'pullback_shrink');
  assert.strictEqual(PA._classifyShortState(daily, { verdict: '上行' }, { dirScore: 1, volRatio: 1, pattern: '无显著形态' }, volShrink), 'up');

  // surge_heavy：近5日涨>10% + 量比>=2 + dirScore>0
  const d2 = Array.from({ length: 260 }, () => ({ date: '2020-01-01', close: 10 }));
  d2[255].close = 10; d2[259].close = 11.5;
  assert.strictEqual(PA._classifyShortState(d2, { verdict: '震荡' }, { dirScore: 1, volRatio: 2.2, pattern: '无显著形态' }, { indicators: { vol5Vs20: 1.2 } }), 'surge_heavy');
  assert.strictEqual(PA._classifyShortState(d2, { verdict: '震荡' }, { dirScore: -1, volRatio: 2.2, pattern: '无显著形态' }, { indicators: { vol5Vs20: 1.2 } }), 'down');

  // rebound_heavy：long下行 + 近5日涨>5% + 量比>=1.3 + dirScore>0
  const d3 = Array.from({ length: 260 }, () => ({ date: '2020-01-01', close: 10 }));
  d3[255].close = 10; d3[259].close = 10.8;
  assert.strictEqual(PA._classifyShortState(d3, { verdict: '下行' }, { dirScore: 1, volRatio: 1.5, pattern: '无显著形态' }, { indicators: { vol5Vs20: 1.2 } }), 'rebound_heavy');
  assert.strictEqual(PA._classifyShortState(d3, { verdict: '下行' }, { dirScore: -1, volRatio: 1.5, pattern: '无显著形态' }, { indicators: { vol5Vs20: 1.2 } }), 'down');

  // breakout_heavy：放量突破前高 + dirScore>0
  assert.strictEqual(PA._classifyShortState(daily, { verdict: '震荡' }, { dirScore: 1, volRatio: 1, pattern: '放量突破前高' }, volShrink), 'breakout_heavy');
  assert.strictEqual(PA._classifyShortState(daily, { verdict: '震荡' }, { dirScore: -1, volRatio: 1, pattern: '放量突破前高' }, volShrink), 'down');
});

// ============================================================
console.log('\n[F3-1/A2/A15] 月线 MACD 对称计分与文案');
check('A2/A15 四种交叉合计分：轴上金叉+1.5、轴上死叉+0.5、轴下金叉-0.5、轴下死叉-1.5', () => {
  const cases = [
    { name: '零轴上方金叉', cur: [2, 1], prev: [-2, -1], expect: 1.5 },
    { name: '零轴上方死叉', cur: [1, 2], prev: [2, 1], expect: 0.5 },
    { name: '零轴下方金叉', cur: [-1, -1.5], prev: [-3, -2], expect: -0.5 },
    { name: '零轴下方死叉', cur: [-2, -1], prev: [-1, -1.5], expect: -1.5 },
  ];
  for (const c of cases) {
    const api = loadPAWithStubs({ ma250: Array(65).fill(10), macd: macdArrays(65, c.cur[0], c.cur[1], c.prev[0], c.prev[1]) });
    const lt = api.calcLongTerm(monthBars(65, 10), null);
    assert.strictEqual(lt.monthlyMacd.lastCross, c.name, 'lastCross 不对：' + lt.monthlyMacd.lastCross);
    assert.strictEqual(lt.monthlyMacd.score, c.expect, `${c.name} 合计分应为 ${c.expect}，实得 ${lt.monthlyMacd.score}`);
    assert.strictEqual(lt.components.macd, c.expect);
  }
});
check('A15 文案：死叉写转弱（偏空），不再写趋势惯性偏多', () => {
  const api = loadPAWithStubs({ ma250: Array(65).fill(10), macd: macdArrays(65, 1, 2, 2, 1) });
  const lt = api.calcLongTerm(monthBars(65, 10), null);
  const line = lt.evidence.find(s => /月线MACD/.test(s)) || '';
  assert.ok(/趋势惯性转弱（偏空）/.test(line), line);
  assert.ok(!/趋势惯性偏多/.test(line), line);
  assert.ok(/当前月为未完成月/.test(line), '应注明当前月未完成');
});

// ============================================================
console.log('\n[F3-2/A3] 结构新鲜度 + brokeHL 回灌');
function structureApi(sh, sl) {
  return loadPAWithStubs({
    ma250: Array(65).fill(10), ma120: Array(65).fill(10),
    sw: true,
    swCfg: true,
    macd: macdArrays(65, 0, 0, 0, 0),
    sw_func: () => ({ highs: sh, lows: sl }),
  });
}
// 因为 loadPAWithStubs 的 __swing 从 cfg.sw 取，重新实现小工厂
function runStructure(sh, sl) {
  const cfg = { ma250: Array(65).fill(10), ma120: Array(65).fill(10), macd: macdArrays(65, 0, 0, 0, 0) };
  let src = fs.readFileSync(path.join(ROOT, 'lib/priceAction.js'), 'utf8');
  src = src.replace('const sw = swingPoints(monthlyRecent, 2);', 'const sw = __swing(monthlyRecent, 2);');
  const sandbox = {
    console, __swing: () => ({ highs: sh, lows: sl }),
    require: (p) => {
      if (p === './analysis') return { SMA: (c, per) => per === 250 ? cfg.ma250 : cfg.ma120, MACD: () => cfg.macd, findSupportResistance: () => ({}) };
      if (p === './capitalFlow') return { computeVolumeIndicators: () => ({ indicators: {}, volumeProfile: null }) };
      if (p === './zoneValidity') return { assessZones: () => ({ resistances: [], supports: [] }), erodeZones: x => x, finalizedBars: a => a };
      if (p === './zoneMethods') return { buildCandidates: () => ({ candidates: [], atr: 1 }) };
      if (p === './zoneResonance') return { mergeResonance: () => ({ resistanceBands: [], supportBands: [] }), INVALID_BUFFER_ATR: 0.3, MIN_KEEP_ATR: 0.2 };
      return {};
    },
    module: { exports: {} }, exports: {},
  };
  sandbox.module.exports = sandbox.exports;
  vm.runInNewContext(src + '\n;this.__calcLongTerm = calcLongTerm;', sandbox, { filename: 'priceAction.js' });
  return sandbox.__calcLongTerm(monthBars(65, 10), null);
}
check('A3 600909 式：HH/HL 但回撤 -49% → stale，结构项 0', () => {
  const lt = runStructure(
    [{ idx: 10, price: 10 }, { idx: 30, price: 12.95 }],
    [{ idx: 15, price: 8 }, { idx: 25, price: 9 }]
  );
  assert.strictEqual(lt.structure, 'HH/HL 上行结构');
  assert.strictEqual(lt.structureStale, true);
  assert.strictEqual(lt.components.structure, 0);
  assert.ok(lt.evidence.some(s => /回撤 22\.78%|回撤/.test(s) && /结构项不计分/.test(s)), lt.evidence.join('|'));
});
check('A3 000783 式：HH/HL 但 brokeHL=true → 结构项 0 且证据写明', () => {
  const lt = runStructure(
    [{ idx: 10, price: 10 }, { idx: 35, price: 10.5 }],
    [{ idx: 15, price: 8 }, { idx: 40, price: 11 }]
  );
  assert.strictEqual(lt.structure, 'HH/HL 上行结构');
  assert.strictEqual(lt.brokeHL, true);
  assert.strictEqual(lt.components.structure, 0);
  assert.ok(lt.evidence.some(s => /已跌破前一个更高低点 11，结构项不再计分（0 分）/.test(s)), lt.evidence.join('|'));
});
check('A3 正向对照：HH/HL + 未破前低 + 回撤<20% + 年龄≤12 → +1', () => {
  const lt = runStructure(
    [{ idx: 10, price: 10 }, { idx: 35, price: 10.5 }],
    [{ idx: 15, price: 8 }, { idx: 40, price: 9 }]
  );
  assert.strictEqual(lt.structureStale, false);
  assert.strictEqual(lt.components.structure, 1);
});
check('A3 LH/LL 且 brokeHL=false → 照旧 -1', () => {
  const lt = runStructure(
    [{ idx: 10, price: 12 }, { idx: 35, price: 10 }],
    [{ idx: 15, price: 8 }, { idx: 40, price: 7 }]
  );
  assert.strictEqual(lt.structure, 'LH/LL 下行结构');
  assert.strictEqual(lt.components.structure, -1);
});

// ============================================================
console.log('\n[F3-3/A14] 年线位置闸门');
check('A14 position<0 且 score≥1 → 不得上行，转震荡 + gate，score 不变', () => {
  // close=10, ma250=11（偏离 -9%），ref(t-20)=10.5 → 斜率上翘 +1；MACD 轴上金叉 +1.5 → 阈值上行，但位置<0 被闸
  const ma250 = Array(65).fill(11); ma250[44] = 10.5;
  const api = loadPAWithStubs({ ma250, swingFn: () => ({ highs: [], lows: [] }), macd: macdArrays(65, 2, 1, -2, -1) });
  const lt = api.calcLongTerm(monthBars(65, 10), null);
  assert.ok(lt.ma250.positionPct < 0, 'fixture positionPct 应<0');
  assert.ok(lt.score >= 1, 'fixture score 应≥1，实得 ' + lt.score);
  assert.strictEqual(lt.verdict, '震荡');
  assert.ok(lt.gate && /上行否定/.test(lt.gate), String(lt.gate));
  assert.ok(lt.evidence.some(s => /年线位置闸门/.test(s)));
});
check('A14 position>0 且 score≤-1 → 不得下行，转震荡 + gate', () => {
  const ma250 = Array(65).fill(9); ma250[44] = 9.5;
  const api = loadPAWithStubs({ ma250, swingFn: () => ({ highs: [], lows: [] }), macd: macdArrays(65, -2, -1, 2, 1) });
  const lt = api.calcLongTerm(monthBars(65, 10), null);
  assert.ok(lt.ma250.positionPct > 0);
  assert.ok(lt.score <= -1, 'score=' + lt.score);
  assert.strictEqual(lt.verdict, '震荡');
  assert.ok(lt.gate && /下行否定/.test(lt.gate));
  assert.ok(lt.evidence.some(s => /年线位置闸门/.test(s)));
});

// ============================================================
console.log('\n[F3-4/A13] 长期因子 verdict 映射与 G2 TECH_SCORE 一致');
check('A13 factorTechnicalLong.signal === G2 TECH_SCORE[verdict]（含 300604 旧 score4→0）', () => {
  const { factorTechnicalLong } = require(path.join(ROOT, 'lib/longTermJudgment'));
  const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2'));
  const map = { '上行': 1, '震荡': 0, '下行': -1 };
  for (const v of ['上行', '震荡', '下行']) {
    const pa = { longTerm: { verdict: v, score: v === '震荡' ? 4 : 0, ma250: null, ma120: null, monthlyMacd: {}, structure: null } };
    const f = factorTechnicalLong(pa);
    const g2score = G2.judge({ techVerdict: v }).items.find(x => x.no === '④').score;
    assert.strictEqual(g2score, map[v]);
    assert.strictEqual(f.signal, map[v], `${v} 映射不一致`);
    assert.strictEqual(f.value, v);
    assert.ok(/趋势评分/.test(f.detail), 'detail 应保留 score');
  }
  assert.strictEqual(factorTechnicalLong({ longTerm: { verdict: '震荡', score: 4 } }).signal, 0, '300604 score4→signal 应为 0');
  const missing = factorTechnicalLong({ longTerm: null });
  assert.ok(/score 缺失\/不可用/.test(missing.detail), '缺失分支文案应改为 score 缺失/不可用');
});

// ============================================================
console.log('\n[F4-1/A7/F4-4/A16/F4-5/A17] 文案、概率、清理');
check('A7 证据：综合评分行含分量与阈值；无「持续运行于年线」；结构失效/缠绕显式写明', () => {
  const ma250 = Array(60).fill(9);
  for (let i = 0; i < 60; i++) {
    if (i >= 10 && i <= 19) ma250[i] = 11;
    else if (i >= 20 && i <= 29) ma250[i] = 9;
    else if (i >= 30 && i <= 38) ma250[i] = 11;
    else if (i === 39) ma250[i] = 8.5;
    else if (i >= 40) ma250[i] = 9;
  }
  const api = loadPAWithStubs({ ma250 });
  const lt = api.calcLongTerm(monthBars(60, 10), null);
  assert.ok(lt.evidence.some(s => /^综合评分 /.test(s) && /阈值 ±1\.0/.test(s) && /年线斜率/.test(s)));
  assert.ok(!lt.evidence.some(s => /持续运行于年线/.test(s)));
  assert.ok(lt.evidence.some(s => /缠绕/.test(s)));
});
check('A16 probability：consistent=false 绝不给高；603288 式 -0.5 → 低', () => {
  assert.strictEqual(PA._calcProbability(false, 2.5), '中');
  assert.strictEqual(PA._calcProbability(false, 2), '中');
  assert.strictEqual(PA._calcProbability(true, 2), '高');
  assert.strictEqual(PA._calcProbability(true, 1), '中');
  assert.strictEqual(PA._calcProbability(false, 0.5), '低');
  assert.notStrictEqual(PA._calcProbability(false, 9), '高');
});
check('A17 26 个月前交叉不写「近期发生」，写「26个月前」；partialMonth/asOf 存在', () => {
  const len = 65; const t = len - 1;
  const dif = new Array(len).fill(0), sig = new Array(len).fill(0);
  const i = t - 26;
  for (let k = 0; k < len; k++) { if (k === i - 1) { dif[k] = -2; sig[k] = -1; } if (k === i) { dif[k] = 2; sig[k] = 1; } }
  const api = loadPAWithStubs({ ma250: Array(len).fill(10), macd: { dif, signal: sig, histogram: dif.map((v, k) => v - sig[k]) } });
  const lt = api.calcLongTerm(monthBars(len, 10), null);
  assert.strictEqual(lt.monthlyMacd.crossBarsAgo, 26);
  const line = lt.evidence.find(s => /月线MACD/.test(s)) || '';
  assert.ok(!/近期发生/.test(line), line);
  assert.ok(/26个月前/.test(line), line);
  assert.strictEqual(lt.monthlyMacd.partialMonth, true);
  assert.ok(lt.monthlyMacd.asOf);
});
check('A17 calcLongTerm 不再出现旧 offset 变量；longTermJudgment 缺失文案一致', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib/priceAction.js'), 'utf8');
  const a = src.indexOf('function calcLongTerm('), b = src.indexOf('function calcShortTerm(');
  const body = src.slice(a, b);
  assert.ok(!/\bconst offset\b/.test(body), 'calcLongTerm 仍有 offset');
  assert.ok(!/K线<250/.test(fs.readFileSync(path.join(ROOT, 'lib/longTermJudgment.js'), 'utf8')));
});

// ============================================================
console.log('\n[F4-2/A8] AI 总结上下文/提示词/版本');
check('A8 context 含 score/components/winding/gate；STAGE2 含矛盾与不得简化；版本已升', () => {
  const M = require(path.join(ROOT, 'lib/ai/techCardSummary'));
  assert.notStrictEqual(M.TECH_CARD_SUMMARY_VERSION, '20261217a');
  const ctx = M._normalizeContext({ symbol: '600909', longTermVerdict: '震荡', longTermScore: -0.5, longTermComponents: { slope: 0, position: -1, macd: 0.5 }, longTermWinding: false, longTermGate: '' });
  assert.strictEqual(ctx.longTermScore, -0.5);
  assert.ok(/slope=0/.test(ctx.longTermComponents || ''));
  assert.strictEqual(ctx.longTermWinding, false);
  assert.ok('longTermGate' in ctx);
  const msgs = M._buildStage2Messages([{ label: M.CARD_LABELS[0], summary: '长期震荡 -0.5' }], ctx);
  const all = msgs.map(m => m.content).join('\n');
  assert.ok(/长期趋势评分/.test(all) && /-0\.5/.test(all), 'stage2 payload 缺新字段');
  assert.ok(M.STAGE2_SYSTEM_PROMPT.includes('评分与判定') || M.STAGE2_SYSTEM_PROMPT.includes('score 与 verdict'));
  assert.ok(/矛盾/.test(M.STAGE2_SYSTEM_PROMPT) && /不得简化/.test(M.STAGE2_SYSTEM_PROMPT));
  assert.ok(M.STAGE1_SYSTEM_PROMPT.includes('score=') && /不一致|矛盾/.test(M.STAGE1_SYSTEM_PROMPT));
  const cleaned = M._cleanSummary('短期偏强但评分与判定冲突，信号有分歧/矛盾，需继续观察。', 800);
  assert.ok(cleaned.includes('评分与判定冲突'), 'cleanSummary 不应删掉矛盾字样');
  // app.js 采集上下文接线
  const app = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  ['longTermScore', 'longTermComponents', 'longTermWinding', 'longTermGate'].forEach(k => assert.ok(app.includes(k), 'app 缺 ' + k));
});

// ============================================================
console.log('\n[F4-3/A9] G2 ④ 震荡 explain/note');
check('A9 verdict=震荡 → score 0、explain 含中性/未达阈值；上行/下行→±1；缺失写数据不可判', () => {
  const G2 = require(path.join(ROOT, 'public/js/stockDecisionG2'));
  const g0 = G2.judge({ techVerdict: '震荡', ext: { longTermScore: 0.5 } });
  const i0 = g0.items.find(x => x.no === '④');
  assert.strictEqual(i0.score, 0);
  const blob = JSON.stringify(i0);
  assert.ok(/中性/.test(blob) && /未达 ±1\.0|未达阈值|未达/.test(blob), blob);
  assert.ok(/score=\+0\.5/.test(blob), blob);
  assert.ok(/不是缺数据/.test(blob), blob);
  assert.strictEqual(G2.judge({ techVerdict: '上行' }).items.find(x => x.no === '④').score, 1);
  assert.strictEqual(G2.judge({ techVerdict: '下行' }).items.find(x => x.no === '④').score, -1);
  const miss = G2.judge({ techVerdict: null }).items.find(x => x.no === '④');
  assert.ok(/数据不可判/.test(miss.note), miss.note);
  const up = G2.judge({ techVerdict: '上行' }).items.find(x => x.no === '④');
  assert.strictEqual(up.note, '长期上行', '既有 note 契约不变');
});

// ============================================================
console.log('\n[F1-1/A12] hub 假时钟与 techFaceJudgment 盘中不落当日');
(async () => {
  await checkAsync('A12(2) 盘中快照：meta.asOf=上一交易日、intradayDropped=1、longTerm 与纯函数 deep equal', async () => {
    const bars = weekdayBars(320, '2026-12-18');
    const now = new Date('2026-12-18T10:30:00+08:00');
    const daily = bars;
    const stockPath = require.resolve(path.join(ROOT, 'lib/stockData'));
    const origCache = require.cache[stockPath];
    require.cache[stockPath] = {
      id: stockPath, filename: stockPath, loaded: true,
      exports: {
        getHistoryDeep: async () => daily,
        getHistoryPeriod: async () => [],
        fetchSinaHistory: async () => [],
        detectMarket: () => ({ tencentCode: 'sh600000' }),
      },
    };
    const hubPath = require.resolve(path.join(ROOT, 'lib/priceActionHub'));
    delete require.cache[hubPath];
    try {
      const hub = require(hubPath);
      hub.invalidateSnapshot('600000');
      const snap = await hub.getPriceActionSnapshot('600000', { force: true, now });
      assert.strictEqual(snap.meta.asOf, '2026-12-17', '盘中 asOf 应为上一交易日');
      assert.strictEqual(snap.meta.intradayDropped, 1);
      const fb = finalizedBars(bars, now);
      const pure = PA.analyzePriceAction(fb, null);
      assert.deepStrictEqual(snap.longTerm, pure.longTerm, 'hub longTerm 应等于 analyzePriceAction(finalBars).longTerm');
      // 同一分钟两次 GET 同 verdict/score（缓存）
      const snap2 = await hub.getPriceActionSnapshot('600000', { now });
      assert.strictEqual(snap2.longTerm.verdict, snap.longTerm.verdict);
      assert.strictEqual(snap2.longTerm.score, snap.longTerm.score);
      // 15:06 收盘后：保留当日
      hub.invalidateSnapshot('600000');
      const snapAfter = await hub.getPriceActionSnapshot('600000', { force: true, now: new Date('2026-12-18T15:06:00+08:00') });
      assert.strictEqual(snapAfter.meta.asOf, '2026-12-18');
      assert.strictEqual(snapAfter.meta.intradayDropped, 0);

      // A12(3) 盘中 recordDailyJudgment 不出现 baseDate=当日
      const tech = require(path.join(ROOT, 'lib/techFaceJudgment'));
      const origWrite = fs.writeFileSync;
      let captured = null;
      fs.writeFileSync = function (p, s) {
        if (String(p).includes('R94TEST')) { captured = String(s); return; }
        return origWrite.apply(fs, arguments);
      };
      try {
        const rec = tech.recordDailyJudgment('R94TEST', snap, {});
        assert.ok(rec, '应返回记录');
        assert.notStrictEqual(rec.baseDate, '2026-12-18', '盘中不得写成当日 baseDate');
        assert.strictEqual(rec.baseDate, '2026-12-17');
        assert.ok(captured && !/"baseDate": "2026-12-18"/.test(captured));
      } finally {
        fs.writeFileSync = origWrite;
      }
    } finally {
      if (origCache) require.cache[stockPath] = origCache; else delete require.cache[stockPath];
      delete require.cache[hubPath];
    }
  });

  const total = pass + fails.length;
  console.log(`\n[test_r94_tech_verdict_fix] 共 ${total} 项：通过 ${pass}，失败 ${fails.length}`);
  if (fails.length) { fails.forEach(f => console.log('  ' + f)); process.exit(1); }
  console.log('全部通过');
})();