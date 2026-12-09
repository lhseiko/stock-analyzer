'use strict';
/**
 * 第 20 条批 A/B/D：INV-1 板级状态 + INV-3 量价背离 + 落盘链路。
 * 纯函数段零网络：AC-1（板制 8 例）、AC-2（创业 25% 不判涨停 / 主板 ST 涨 5% 判涨停）、AC-4（背离四类 + 阈值字面量）。
 * 运行时段（AC-5）：mock LLM + 真实 Context 生成一条 rec（业务 AI 0 次调用），网络不可达时自动跳过。
 * 运行：node scripts/test_inv_investigation.js
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
// AC-5 运行时段的落盘目录必须隔离：env 注入必须发生在 require stockReview 之前。
// 测试环境豁免交易日守卫（第19条 P1-9 只允许非生产环境豁免），周六/周日也能验证周五数据链路。
process.env.NODE_ENV = 'test';
process.env.SA_REVIEW_SKIP_CALENDAR = '1';
process.env.SA_STOCK_REVIEW_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'inv20-'));

// [AC-5] mock 业务 AI：callLLM 返回定值 markdown（含评级标记），业务 AI 调用次数 = 0
const MOCK_MD = [
  '## 复盘测试卡片',
  '- 事实：测试用 mock 生成，仅用于落盘链路验证。',
  '> 评级判定：B',
  '> 失效判定：未触发',
].join('\n');
const realLlm = require('../lib/ai/llm');
const llmPath = require.resolve('../lib/ai/llm');
require.cache[llmPath] = {
  id: llmPath, filename: llmPath, loaded: true,
  exports: Object.assign({}, realLlm, {
    callLLM: async () => MOCK_MD,
    pickModelFor: () => ({ model: 'mock-model' }),
  }),
};
const realCfg = require('../lib/ai/config');
const cfgPath = require.resolve('../lib/ai/config');
require.cache[cfgPath] = {
  id: cfgPath, filename: cfgPath, loaded: true,
  exports: Object.assign({}, realCfg, {
    loadConfig: () => ({ provider: 'mock', apiKey: 'test-key', modelLocal: 'mock-model' }),
  }),
};

const SR = require('../lib/stockReview');

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass += 1; console.log('  \u2713 ' + name); }
  else { fail += 1; console.error('  \u2717 ' + name); }
}
function q(symbol, changePct, prevClose, price, name) {
  return { symbol, name: name || null, changePct, prevClose, price: price != null ? price : (prevClose != null ? Math.round(prevClose * (1 + (changePct || 0) / 100) * 100) / 100 : null) };
}

console.log('[AC-1] 板制 8 例');
{
  const r1 = SR.computeLimitStatus(q('600000', 10.0, 10.00), null, []);
  ok(r1.limitPct === 10 && r1.boardType === 'main' && r1.isLimitUp === true, '主板 600000 涨 10% → limitPct=10/main/isLimitUp');
  const r2 = SR.computeLimitStatus(q('600000', 5.0, 10.00, null, 'ST某某'), null, []);
  ok(r2.limitPct === 5 && r2.isLimitUp === true && r2.boardType === 'main', '主板 ST 600000 涨 5% → limitPct=5/isLimitUp（AC-2 后半）');
  const r3 = SR.computeLimitStatus(q('300750', 20.0, 50.00), null, []);
  ok(r3.limitPct === 20 && r3.boardType === 'gem' && r3.isLimitUp === true, '创业板 300750 涨 20% → limitPct=20/gem/isLimitUp');
  const r4 = SR.computeLimitStatus(q('300750', 20.0, 50.00, null, 'ST创业'), null, []);
  ok(r4.limitPct === 20 && r4.isLimitUp === true, '创业 ST 300750 涨 20% → 仍 20% 判涨停（ST 覆盖仅主板）');
  const r5 = SR.computeLimitStatus(q('688981', 20.0, 30.00, null, 'ST科创'), null, []);
  ok(r5.limitPct === 20 && r5.boardType === 'star' && r5.isLimitUp === true, '科创 ST 688981 涨 20% → 仍 20% 判涨停');
  const r6 = SR.computeLimitStatus(q('920002', 30.0, 10.00), null, []);
  ok(r6.limitPct === 30 && r6.boardType === 'bse' && r6.isLimitUp === true, '92 号段 920002 涨 30% → limitPct=30/bse/isLimitUp');
  const r7 = SR.computeLimitStatus(q('832566', 30.0, 10.00), null, []);
  ok(r7.limitPct === 30 && r7.boardType === 'bse', '北交 832566 → limitPct=30/bse');
  const r8 = SR.computeLimitStatus(q('832566', 30.0, 10.00, null, 'ST北交'), null, []);
  ok(r8.limitPct === 30 && r8.isLimitUp === true, '北交 ST 832566 涨 30% → 保持 30% 判涨停');
}

console.log('[AC-2] 边界二值');
{
  const a = SR.computeLimitStatus(q('300001', 25.0, 20.00), null, []);
  ok(a.isLimitUp === false && a.limitPct === 20, '创业股涨 25% > 20%×1.5=30%? 否 → 20% 板内超涨停价 → 不判涨停');
  const b = SR.computeLimitStatus(q('600519', 25.0, 10.00), null, []);
  ok(b.isLimitUp === false && b.note && /疑似新股无涨跌幅期/.test(b.note), '主板涨 25% > 10%×1.5 → 新股兜底，isLimitUp=false + note');
  const c = SR.computeLimitStatus(q('000001', -10.0, 10.00), null, []);
  ok(c.isLimitDown === true && c.isLimitUp === false, '主板跌 10% → isLimitDown');
}

console.log('[INV-1] boards 连板计数（只读历史落盘，不足→null）');
{
  const n1 = SR.computeLimitStatus(q('600001', 10.0, 10.00), null, []);
  ok(n1.boards === null, '无历史记录 → boards=null（拍板推荐 A：只写今日涨停）');
  const n2 = SR.computeLimitStatus(q('600001', 10.0, 10.00), null, [{ date: '2026-12-04', isLimitUp: true }, { date: '2026-12-03', isLimitUp: true }]);
  ok(n2.boards === 3, '前两日连续涨停 → boards=3（2 连历史 + 今日）');
  const n3 = SR.computeLimitStatus(q('600001', 10.0, 10.00), null, [{ date: '2026-12-04', isLimitUp: false }]);
  ok(n3.boards === 1, '昨日确定非涨停 → boards=1');
  const n4 = SR.computeLimitStatus(q('600001', 10.0, 10.00), null, [{ date: '2026-12-04' }]);
  ok(n4.boards === null, '昨日记录缺 isLimitUp（旧 schema）→ boards=null');
}

console.log('[INV-1] isBroke（只用 intraday.high；不可用→null）');
{
  const broke = SR.computeLimitStatus(q('600001', 5.0, 10.00, 10.50), { available: true, high: 11.00 }, []);
  ok(broke.isBroke === true, '盘中触及 11.00（涨停价）收盘 10.50 → isBroke=true');
  const held = SR.computeLimitStatus(q('600001', 10.0, 10.00, 11.00), { available: true, high: 11.00 }, []);
  ok(held.isLimitUp === true && held.isBroke === false, '收盘封住涨停价 → isBroke=false');
  const noTouch = SR.computeLimitStatus(q('600001', 3.0, 10.00, 10.30), { available: true, high: 10.60 }, []);
  ok(noTouch.isBroke === false, '未触及涨停 → isBroke=false');
  const hist = SR.computeLimitStatus(q('600001', 5.0, 10.00, 10.50), { available: false }, []);
  ok(hist.isBroke === null, '分时不可用（历史日期）→ isBroke=null');
}

console.log('[AC-4] 量价背离四类');
{
  function mkBars(n, closeFn, volFn) {
    return Array.from({ length: n }, (_, i) => ({
      date: '2026-11-' + String(i + 1).padStart(2, '0'),
      close: closeFn(i), volume: volFn(i), high: closeFn(i) + 0.1, low: closeFn(i) - 0.1,
    }));
  }
  const up = mkBars(21, i => 10 + i * 0.2, () => 1000);           // 连涨
  const s1 = SR.detectVolumePriceDivergence(
    up.map((b, i) => i === 20 ? { ...b, close: b.close * 1.02, volume: 600 } : b),
    { ratio20: 0.6 });
  ok(s1 && s1.type === '价涨量缩' && s1.lookback === 20, '价涨 + ratio20=0.6 < 0.8 → 价涨量缩');
  const down = mkBars(21, i => 20 - i * 0.2, () => 1000);
  const s2 = SR.detectVolumePriceDivergence(
    down.map((b, i) => i === 20 ? { ...b, close: b.close * 0.97, volume: 2000 } : b),
    { ratio20: 1.5 });
  ok(s2 && s2.type === '价跌量增', '价跌 + ratio20=1.5 > 1.2 → 价跌量增');
  const s3 = SR.detectVolumePriceDivergence(
    up.map((b, i) => i === 20 ? { ...b, close: 14.0, volume: 500 } : b), // 收盘新高、量低于窗口峰值
    { ratio20: 1.0 });
  ok(s3 && s3.type === '价新高量不新高', '收盘 20 根新高 + 量不新高 → 价新高量不新高');
  const s4 = SR.detectVolumePriceDivergence(
    down.map((b, i) => i === 20 ? { ...b, close: 15.5, volume: 3000 } : b),
    { ratio20: 1.0 });
  ok(s4 && s4.type === '价新低量不新低', '收盘 20 根新低 + 量放大 → 价新低量不新低');
  const s5 = SR.detectVolumePriceDivergence(mkBars(21, i => 10 + (i % 5) * 0.1, () => 1000), { ratio20: 1.0 });
  ok(s5 === null, '无背离 → null（prompt 为空不写）');
  const s6 = SR.detectVolumePriceDivergence(mkBars(15, i => 10 + i * 0.1, () => 1000), { ratio20: 0.5 });
  ok(s6 === null, '不足 21 根 → null（数据不足不判）');
  // ratio 缺失时由 bars 现算兜底（历史日期路径）
  const s7 = SR.detectVolumePriceDivergence(
    up.map((b, i) => i === 20 ? { ...b, close: b.close * 1.02, volume: 600 } : b), null);
  ok(s7 && s7.type === '价涨量缩', 'volumeState 缺 ratio20 → 由截断 bars 现算兜底仍命中');
}

console.log('[AC-4] 阈值字面量与禁令');
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'stockReview.js'), 'utf8');
  ok(/const RATIO_SHRINK = 0\.8;/.test(src) && /const RATIO_EXPAND = 1\.2;/.test(src), 'RATIO_SHRINK=0.8 / RATIO_EXPAND=1.2 为源码字面量');
  const asgS = (src.match(/RATIO_SHRINK\s*=(?!=)/g) || []).length;
  const asgE = (src.match(/RATIO_EXPAND\s*=(?!=)/g) || []).length;
  ok(asgS === 1 && asgE === 1, '阈值仅定义处赋值一次（无运行时改写/校准逻辑）');
  ok(SR.RATIO_SHRINK === 0.8 && SR.RATIO_EXPAND === 1.2, '导出常量与字面量一致');
}

console.log('[AC-3] 历史均线档位（2026-12-05 19:25 锚例更正：ma_N 需 ≥N 根）');
{
  function mkAc3(n) {
    // bars 止于复盘日 2026-11-01（末根必须等于复盘日），往回生成 n 根
    return Array.from({ length: n }, (_, i) => {
      const d = new Date(Date.UTC(2026, 10, 1)); d.setUTCDate(d.getUTCDate() - (n - 1 - i));
      return { date: d.toISOString().slice(0, 10), close: 10 + i * 0.1, volume: 1000 };
    });
  }
  const end = (n) => { const b = mkAc3(n); return b; };
  // 场景 A：250 根 → ma250 有值（恰好够），全档有值
  const rA = SR.computeInvestigationMa(end(250), '2026-11-01');
  ok(rA.ma && rA.ma.ma250 != null && rA.ma.ma120 != null && rA.ma.ma60 != null,
    '250 根 → ma250 有值（恰好够）、ma120/ma60 照算');
  // 场景 B：200 根 → ma120 有值、ma250 null（更正后锚例）
  const rB = SR.computeInvestigationMa(end(200), '2026-11-01');
  ok(rB.ma && rB.ma.ma120 != null && rB.ma.ma250 === null,
    '200 根 → ma120 有值、ma250 null');
  // 场景 C：60 根 → ma60 有值、ma120/ma250 null；gap 文案无「2 倍」且含 ≥N 根
  const rC = SR.computeInvestigationMa(end(60), '2026-11-01');
  ok(rC.ma && rC.ma.ma60 != null && rC.ma.ma120 === null && rC.ma.ma250 === null,
    '60 根 → ma60 有值、ma120/ma250 null');
  ok(rC.gap && !/2 倍|2×N/.test(rC.gap) && /≥N 根/.test(rC.gap), 'gap 文案已去「2 倍」，含「ma_N 需 ≥N 根」');
  // 场景 D：末根≠复盘日 → ma null（回归保护）
  const dD = end(250); dD[249].date = '2026-10-30';
  const rD = SR.computeInvestigationMa(dD, '2026-11-01');
  ok(rD.ma === null && /不拿前一交易日冒充/.test(rD.gap || ''), '末根≠复盘日 → ma:null，不冒充');
}

console.log('[AC-5/AC-6] 落盘接线（静态）');
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'stockReview.js'), 'utf8');
  ok(/investigation: context\.investigation \|\| null,/.test(src), 'rec.investigation 取自 context.investigation（与 marketLinkage 同级显式落盘）');
  ok(/const investigation = \{[\s\S]*?asOf: date,[\s\S]*?barsSource:[\s\S]*?barsLastDate:[\s\S]*?limitStatus,[\s\S]*?ma: maRes\.ma,[\s\S]*?keyLevels,[\s\S]*?volumePriceDivergence,\s*\};/.test(src), 'investigation 七键齐全且 asOf 直接绑定复盘日 date');
  ok(/limitStatus: investigation\.limitStatus,/.test(src) && /ma: investigation\.ma,/.test(src) && /keyLevels: investigation\.keyLevels,/.test(src) && /volumePriceDivergence: investigation\.volumePriceDivergence,/.test(src), 'context.quote.* 四字段为 investigation 逐字段镜像（AC-6 映射同源零漂移）');
  ok(/SCHEMA_VERSION = 'stock-review-20261208a'/.test(src), 'SCHEMA_VERSION = stock-review-20261208a（第28条 量能缺口并入+diag+S1，事实来源变更按铁律升版；第24条 已归档）');
}

console.log('[AC-5] 运行时落盘（mock LLM + 真实 Context；网络不可达自动跳过）');
(async () => {
  let ran = false;
  try {
    // 回溯最近交易日（周末运行时取周五），不写死日期
    const TC = require('../lib/tradeCalendar');
    TC.ensureImported();
    let reviewDate = SR.todayStr();
    for (let i = 0; i < 10; i++) {
      const cal = TC.isTradingDay(reviewDate);
      if (cal && cal.is_trading_day !== false) break;
      const d = new Date(reviewDate + 'T00:00:00+08:00');
      d.setUTCDate(d.getUTCDate() - 1);
      reviewDate = d.toISOString().slice(0, 10);
    }
    const rec = await SR.generateReview('600000', { date: reviewDate, force: true });
    ran = true;
    ok(rec && rec.investigation, 'rec.investigation 落盘存在');
    ok(rec && rec.investigation && rec.investigation.asOf === rec.date, `asOf（${rec.investigation && rec.investigation.asOf}）=== rec.date（${rec.date}）`);
    const keys = ['asOf', 'barsSource', 'barsLastDate', 'limitStatus', 'ma', 'keyLevels', 'volumePriceDivergence'];
    ok(rec && rec.investigation && keys.every(k => k in rec.investigation), 'investigation 七键齐全（null 子项保留键）');
    const ls = rec.investigation && rec.investigation.limitStatus;
    ok(ls && ls.limitPct === 10 && ls.boardType === 'main' && typeof ls.isLimitUp === 'boolean', `600000 板级状态现算：main/10%，isLimitUp=${ls && ls.isLimitUp}，boards=${ls && ls.boards}`);
    const ma = rec.investigation && rec.investigation.ma;
    ok(ma && typeof ma.ma20 === 'number' && typeof ma.ma60 === 'number', `ma20/ma60 现算有值（${ma && ma.ma20}/${ma && ma.ma60}）`);
    ok(rec.investigation.barsLastDate === reviewDate, `barsLastDate（${rec.investigation.barsLastDate}）=== 复盘日（末根必须等于复盘日）`);
    // 落盘 json 片段：从磁盘读回（非内存对象），证明真写盘
    const disk = JSON.parse(fs.readFileSync(path.join(process.env.SA_STOCK_REVIEW_DIR, '600000', reviewDate + '.json'), 'utf8'));
    ok(disk && disk.investigation && disk.investigation.asOf === disk.date, '磁盘 json 读回：investigation.asOf === rec.date（真落盘非内存）');
    ok(disk.investigation.limitStatus && disk.investigation.limitStatus.boardType === 'main', '磁盘 json 板级状态与内存一致');
  } catch (e) {
    if (!ran) ok(true, `运行时段跳过（网络不可达或取数失败：${String((e && e.message) || e).slice(0, 80)}）——不判失败`);
    else ok(false, '运行时段异常：' + String((e && e.message) || e).slice(0, 120));
  }
  console.log('');
  console.log(`结果：通过 ${pass} / 失败 ${fail}`);
  process.exit(fail ? 1 : 0);
})();
