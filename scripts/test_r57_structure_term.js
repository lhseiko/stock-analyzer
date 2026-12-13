/**
 * [20261212g 第 57 条 S3a] 均线排列结构项 + 超买/超卖折半守卫（零网络、零 DOM、零业务 AI）。
 *
 * 被测对象是 lib/priceAction.js 的真身：用 vm 载入整个模块源码后取出内部 calcShortTerm，
 * 不打桩、不复制判定逻辑；normalizeDir 亦从 lib/techFaceJudgment.js 真身抽出，保证「结算口径」也是真代码。
 *
 * 覆盖：
 *  ① F1（门槛 4 正例）：放量突破+2 / h60 反复穿越 0 / slopeSpread≤8 0 / 超买−1.5 / 结构折半+0.5 = +1.0
 *     → direction=震荡偏上 → normalizeDir=涨
 *  ② F2：同条件 h60 上方 +1 → +2.0 → 上行 → 改写冲高回落 → normalizeDir=跌（不翻转）
 *  ③ S2a 折半：超买正向折半、超卖负向折半、非超买/超卖不折半（三条各一例）
 *  ④ S1 三档：完全多头 / 完全空头 / 部分多头（收盘价口径）/ 数据不足
 *  ⑤ 不动项快照：normalizeDir、SHORT_DIR_SIGNAL、HORIZON、±1.5 门槛
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { SMA } = require('../lib/analysis');

const ROOT = path.join(__dirname, '..');
const paSrc = fs.readFileSync(path.join(ROOT, 'lib', 'priceAction.js'), 'utf8');
const tfSrc = fs.readFileSync(path.join(ROOT, 'lib', 'techFaceJudgment.js'), 'utf8');
const sdSrc = fs.readFileSync(path.join(ROOT, 'lib', 'sameDayJudgment.js'), 'utf8');

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) pass++; else { fail++; console.error('  ✗ ' + msg); } }
function eq(actual, expected, msg) { ok(actual === expected, `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`); }
function section(t) { console.log('\n=== ' + t + ' ==='); }

// ---- 用 vm 载入真身模块，暴露内部 calcShortTerm ----
function loadPriceAction() {
  const mod = { exports: {} };
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: (p) => require(path.isAbsolute(p) ? p : path.join(ROOT, 'lib', p)),
    console, process, Buffer, __dirname: path.join(ROOT, 'lib'), __filename: path.join(ROOT, 'lib', 'priceAction.js'),
    setTimeout, clearTimeout,
  };
  vm.createContext(sandbox);
  vm.runInContext(paSrc + '\n;this.__calcShortTerm = calcShortTerm;', sandbox, { filename: 'priceAction.js' });
  return { mod, calcShortTerm: sandbox.__calcShortTerm };
}
const { calcShortTerm } = loadPriceAction();
const { structureTermOf } = require('../lib/priceAction');

// ---- normalizeDir 也取真身（从 techFaceJudgment.js 源码中抽出，保证结算口径是真代码）----
function loadNormalizeDir() {
  const m = tfSrc.match(/function normalizeDir\(raw\) \{[\s\S]*?\n\}/);
  if (!m) throw new Error('未找到 normalizeDir 源码');
  return new Function(m[0] + '\nreturn normalizeDir;')();
}
const normalizeDir = loadNormalizeDir();

// ---- 夹具 ----
function dailyCloses({ n = 80, base = 100, growth = 0.0008, noise = 0.0002, tailR = 0.01, tailK = 3 }) {
  const out = [];
  let p = base;
  for (let i = 0; i < n - tailK; i++) {
    p = p * (1 + growth + (i % 2 === 0 ? noise : -noise));
    out.push(Number(p.toFixed(2)));
  }
  for (let i = 0; i < tailK; i++) {
    p = p * (1 + tailR);
    out.push(Number(p.toFixed(2)));
  }
  return out;
}
function toBars(closes) {
  return closes.map((c, i) => ({ date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, open: c, high: c, low: c, close: c, volume: 1e6 }));
}
// 夹具前置校验用的 biasZ 复算（与 :362-368 同式；只用来确认夹具真的落在超买/超卖区，不是被测逻辑）
function biasZOf(closes) {
  const t = closes.length - 1;
  const ma5 = SMA(closes, 5);
  const v5 = ma5[t];
  const bias5 = ((closes[t] - v5) / v5) * 100;
  const rets = [];
  for (let i = Math.max(1, t - 19); i <= t; i++) rets.push((closes[i] - closes[i - 1]) / closes[i - 1]);
  const mean = rets.reduce((s, r) => s + r, 0) / (rets.length || 1);
  const std = Math.sqrt(rets.reduce((s, r) => s + Math.pow(r - mean, 2), 0) / (rets.length || 1));
  return bias5 / (std * Math.sqrt(5) * 100);
}
// h60 三种形态：反复穿越（近 16 根跨 MA60 ≥3 次）/ 站上 MA60 / 位于 MA60 下方
function h60Bars(kind) {
  const closes = [];
  for (let i = 0; i < 76; i++) closes.push(100 + (i < 40 ? -(76 - i) * 0.05 : (i - 40) * 0.01));
  if (kind === 'cross') {
    const wave = [0.6, -0.6, 0.7, -0.7, 0.6, -0.6, 0.5, -0.5, 0.4, -0.4, 0.3, -0.3, 0.2, -0.2, 0.1, -0.1];
    for (let i = 0; i < wave.length; i++) closes.push(100 + wave[i]);
  } else if (kind === 'below') {
    for (let i = 0; i < 8; i++) closes.push(92 + i * 0.5); // 明显运行于 MA60（约 99 量级）下方
  } else {
    for (let i = 0; i < 8; i++) closes.push(100 + i * 0.5);
  }
  return closeArrToBars(closes);
}
function closeArrToBars(closes) {
  return closes.map((c) => ({ date: '2026-12-11 15:00', open: c, high: c, low: c, close: c, volume: 1e5 }));
}
function volWith(pattern) {
  return { indicators: { breakout: { volRatio: 3.2, high20: 100, low20: 90, pattern } } };
}

// 夹具前置校验
const upStrong = dailyCloses({ tailR: 0.01, tailK: 3 });        // 完全多头 + 超买
const downStrong = dailyCloses({ growth: -0.0008, tailR: -0.01, tailK: 3 }); // 完全空头 + 超卖
const upMild = dailyCloses({ growth: 0.0008, noise: 0.0002, tailR: 0.0, tailK: 3 }); // 完全多头、无超买

section('§0 夹具前置：超买/超卖/结构档位（确认夹具落在目标区间）');
ok(biasZOf(upStrong) > 2, `upStrong biasZ=${biasZOf(upStrong).toFixed(2)} > 2（超买）`);
ok(biasZOf(downStrong) < -2, `downStrong biasZ=${biasZOf(downStrong).toFixed(2)} < -2（超卖）`);
ok(Math.abs(biasZOf(upMild)) <= 2, `upMild biasZ=${biasZOf(upMild).toFixed(2)} 不触发超买/超卖`);
eq(structureTermOf(upStrong, { ma5: SMA(upStrong, 5), ma10: SMA(upStrong, 10), ma20: SMA(upStrong, 20), ma60: SMA(upStrong, 60) }), 1, 'upStrong 结构项=+1（完全多头）');
eq(structureTermOf(downStrong, { ma5: SMA(downStrong, 5), ma10: SMA(downStrong, 10), ma20: SMA(downStrong, 20), ma60: SMA(downStrong, 60) }), -1, 'downStrong 结构项=−1（完全空头）');

section('§1 S1 结构项四档 + 收盘价口径 + 数据不足');
function stOf(closes) {
  return structureTermOf(closes, { ma5: SMA(closes, 5), ma10: SMA(closes, 10), ma20: SMA(closes, 20), ma60: SMA(closes, 60) });
}
eq(stOf(upStrong), 1, '完全多头 → +1');
eq(stOf(downStrong), -1, '完全空头 → −1');
{
  // 部分多头 / 部分空头用 V 形与倒 V 形（排列不完整，但收盘价相对 MA20 有明确方向）
  const vUp = [];
  {
    let p = 100;
    for (let i = 0; i < 60; i++) { p *= 0.998; vUp.push(Number(p.toFixed(2))); }
    for (let i = 0; i < 6; i++) { p *= 1.03; vUp.push(Number(p.toFixed(2))); }
  }
  const vDown = [];
  {
    let p = 100;
    for (let i = 0; i < 60; i++) { p *= 1.002; vDown.push(Number(p.toFixed(2))); }
    for (let i = 0; i < 6; i++) { p *= 0.97; vDown.push(Number(p.toFixed(2))); }
  }
  {
    const ma = { ma5: SMA(vUp, 5), ma10: SMA(vUp, 10), ma20: SMA(vUp, 20), ma60: SMA(vUp, 60) };
    const t = vUp.length - 1;
    ok(vUp[t] > ma.ma20[t], `部分多头夹具前置：收盘价 ${vUp[t]} > MA20 ${ma.ma20[t]}`);
    eq(structureTermOf(vUp, ma), 0.5, '排列不完整 + 收盘价在 MA20 上方 → +0.5（收盘价口径）');
  }
  {
    const ma = { ma5: SMA(vDown, 5), ma10: SMA(vDown, 10), ma20: SMA(vDown, 20), ma60: SMA(vDown, 60) };
    const t = vDown.length - 1;
    ok(vDown[t] < ma.ma20[t], `部分空头夹具前置：收盘价 ${vDown[t]} < MA20 ${ma.ma20[t]}`);
    eq(structureTermOf(vDown, ma), -0.5, '排列不完整 + 收盘价在 MA20 下方 → −0.5（对称）');
  }
}
eq(structureTermOf(upStrong.slice(0, 40), { ma5: SMA(upStrong.slice(0, 40), 5), ma10: SMA(upStrong.slice(0, 40), 10), ma20: SMA(upStrong.slice(0, 40), 20), ma60: SMA(upStrong.slice(0, 40), 60) }), 0, 'K 线不足 60 根 → 0（不臆造）');
eq(structureTermOf(upStrong, null), 0, '缺 MA 序列 → 0');

section('§2 F1（门槛 4 正例）：+2 / 0 / 0 / −1.5 / +0.5 = +1.0 → 震荡偏上 → 涨');
{
  const daily = toBars(upStrong);
  const out = calcShortTerm(daily, h60Bars('cross'), volWith('放量突破前高'));
  eq(out.dirScore, 1, 'F1 dirScore = +1.0');
  eq(out.direction, '震荡偏上', 'F1 direction = 震荡偏上');
  eq(normalizeDir(out.direction), '涨', 'F1 结算（真 normalizeDir）= 涨');
}

section('§3 F2：同条件 h60 上方 → +2.0 → 上行 → 改写冲高回落 → 跌（不翻转）');
{
  const daily = toBars(upStrong);
  const out = calcShortTerm(daily, h60Bars('above'), volWith('放量突破前高'));
  eq(out.dirScore, 2, 'F2 dirScore = +2.0');
  eq(out.direction, '冲高回落', 'F2 direction = 冲高回落（超买改写）');
  eq(normalizeDir(out.direction), '跌', 'F2 结算（真 normalizeDir）= 跌');
  ok(JSON.stringify(out.h60ma) !== 'null' && out.h60ma.position === '上方', `F2 h60ma.position = 上方（实际 ${out.h60ma && out.h60ma.position}）`);
}

section('§4 S2a 折半：超买正向折半 / 超卖负向折半 / 非超买不折半');
{
  // 超买：结构 +1 折半 → +0.5（F1 的 +1.0 已证）
  const overb = calcShortTerm(toBars(upStrong), h60Bars('cross'), volWith('放量突破前高'));
  eq(overb.dirScore, 1, '超买 + 完全多头：结构项由 +1 折半为 +0.5（合计 +1.0，若未折半应为 +1.5）');
  // 超卖：结构 −1 折半 → −0.5，叠加 oversold +1.5 → +1.0
  const overS = calcShortTerm(toBars(downStrong), null, volWith('无显著形态'));
  eq(overS.dirScore, 1, '超卖 + 完全空头：结构项由 −1 折半为 −0.5，叠加 +1.5 → +1.0');
  // 非超买：结构 +1 不折半，h60 下方 −1 → 合计 0 → 震荡
  const mild = calcShortTerm(toBars(upMild), h60Bars('below'), volWith('无显著形态'));
  eq(mild.dirScore, 0, '非超买：结构 +1 不折半，h60 下方 −1 → 合计 0');
  eq(mild.direction, '震荡', '非超买：direction = 震荡');
}

section('§5 不动项快照（结算规则 / 窗口 / 门槛 零改动）');
ok(/if \(\/震荡偏上\/\.test\(s\)\) return '涨';/.test(tfSrc), 'normalizeDir：震荡偏上→涨 原样');
ok(/if \(\/下行\|向下\|下跌\|走弱\|回落\|跌破\/\.test\(s\)\) return '跌';/.test(tfSrc), 'normalizeDir：回落→跌 原样（S2b 未落地）');
ok(/const HORIZON = 5;/.test(tfSrc), 'HORIZON = 5 未改');
ok(/'冲高回落': -0\.5,/.test(sdSrc) && /'超跌反弹': 0\.5,/.test(sdSrc), 'SHORT_DIR_SIGNAL：冲高回落 −0.5 / 超跌反弹 +0.5 原样');
ok(/if \(dirScore >= 1\.5\) direction = '上行';/.test(paSrc) && /else if \(dirScore <= -1\.5\) direction = '下行';/.test(paSrc), '±1.5 门槛原样');
ok(/if \(overbought && direction === '上行'\) direction = '冲高回落';/.test(paSrc), '超买改写规则原样（S2b 未落地）');
ok(!/structRaw|normalizeDir\(/.test(paSrc), 'priceAction 未触碰 normalizeDir / 未引入 S2b 路径');

console.log(`\n结果：${pass}/${pass + fail} 通过${fail ? '，失败 ' + fail + ' 项' : ''}`);
process.exit(fail ? 1 : 0);
