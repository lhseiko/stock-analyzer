/**
 * [第29条 S1-a/G0-④] assertBarFinalized 三项单测（外审 M3 门禁：不过不得进验收）
 * 运行：node scripts/test_stock_review_bar_finalized.js
 * ①低换手无假阳性 ②双源同值无假阳性 ③真实未定稿命中（三形态：换手率双源/推算标记/快照高低不一致）
 */
const { assertBarFinalized, BAR_FINAL_PRICE_TOL, BAR_FINAL_TURNOVER_TOL } = require('../lib/stockReview');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name); }
}

// 基准末根（定稿口径）：量/换手自洽、无推算标记
const baseBar = { date: '2026-12-07', open: 35.70, close: 36.83, high: 37.00, low: 35.53, volume: 20849880, amount: 759261830, turnover: 0.375 };

// ① 低换手无假阳性：实时换手率 0.38 vs 日K 0.375（偏差 1.33%，两位小数舍入量级）→ 定稿
{
  const r = assertBarFinalized([baseBar], { realtimeTurnover: 0.38 });
  ok(r.finalized === true, '①低换手 0.38% vs 0.375% 舍入量级偏差 → 定稿（无假阳性）');
  ok(r.signals.some(s => s.name === 'turnoverCross') && r.signals.find(s => s.name === 'turnoverCross').devPct <= BAR_FINAL_TURNOVER_TOL, '①换手率交叉信号已记录且在容差内');
}

// ② 双源同值无假阳性：快照含收盘（尾盘段末点 ≥ 15:00）且高低价与日K一致 → 定稿
{
  const snap = {
    available: true, dateMatches: true, high: 37.00, low: 35.53,
    segments: [{ name: '尾盘', from: '1430', to: '1500', chgPct: 0.2, volPct: 18 }],
  };
  const r = assertBarFinalized([baseBar], { snapshot: snap });
  ok(r.finalized === true, '②快照含收盘且高低价同值 → 定稿（无假阳性）');
  ok(r.signals.some(s => s.name === 'snapshotHiLo'), '②快照高低价比对信号已记录');
}

// ③a 换手率双源交叉：实时 0.50 vs 日K 0.375（偏差 33.3%，12-07 海天真实形态）→ 未定稿
{
  const r = assertBarFinalized([baseBar], { realtimeTurnover: 0.50 });
  ok(r.finalized === false, '③a换手率双源偏差 33.3% → 未定稿');
  ok(r.reason && r.reason.indexOf('换手率') !== -1, '③a原因指明换手率双源');
}

// ③b 推算值标记：末根带 turnoverEstimated → 未定稿
{
  const r = assertBarFinalized([{ ...baseBar, turnoverEstimated: true, turnoverBasis: 'float' }], {});
  ok(r.finalized === false, '③b末根推算标记 → 未定稿');
}

// ③c 快照含收盘但高低价不一致（偏差 > 0.1%）→ 未定稿
{
  const snap = {
    available: true, dateMatches: true, high: 36.98, low: 35.55, // 偏差 0.054%/0.056%… 用更大偏差确保命中
    segments: [{ name: '尾盘', from: '1430', to: '1501', chgPct: 0.2, volPct: 18 }],
  };
  // [第29条 第二轮返工 Y3] 单向包含判定后，旧 fixture（快照被日K包住）属快照漏采极值 → 已改为通过；
  // 本断言的测试意图「快照与日K矛盾 → 未定稿」改用溢出样本：快照高点 37.50 > 日K 37.00（溢出 1.35% 超容差）
  const snapBad = { ...snap, high: 37.50, low: 35.55 };
  const r = assertBarFinalized([baseBar], { snapshot: snapBad });
  ok(r.finalized === false, '③c快照溢出日K区间（37.50>37.00）超容差 → 未定稿（Y3 单向包含语义）');
  // 盘中快照（不含收盘）不判：日K超出快照范围属正常（快照后有新价）
  const snapIntraday = { ...snap, segments: [{ name: '午后', from: '1300', to: '1429', chgPct: 0.2, volPct: 30 }] };
  const r2 = assertBarFinalized([baseBar], { snapshot: snapIntraday });
  ok(r2.finalized === true, '③c盘中快照（不含收盘）超出范围 → 不判未定稿（无假阳性）');
}

// 边界：无末根 → 未定稿（reason 如实）；空数组同
{
  ok(assertBarFinalized([], {}).finalized === false, '边界：空 bars → 未定稿（不臆判）');
}

console.log('\n===== 结果：' + pass + ' 通过 / ' + fail + ' 失败 =====');
process.exit(fail ? 1 : 0);
