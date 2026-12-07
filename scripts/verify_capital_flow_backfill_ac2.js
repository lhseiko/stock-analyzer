'use strict';
/**
 * 第 23 条 20261206a：AC-2 真实库双态验证（07 v4 AC-2）。
 *
 * 判据（07 v4 AC-2，ASK-23 裁定 3：改真实库判据、免混合夹具）：
 *   主态   asOf=2026-12-04，601318 20 日窗口 mainNet 有值、netAmount=null、
 *          mainNetAvailable=true、mainNetMeta 覆盖天数=20（起止以库内实算为准）；
 *          其余 7 只 0 天 sina 同规则成立（mainNet 有值、四档全 null）。
 *   第二态 事务内临时剔除任一 external 行 → 该期 mainNet=null；验后 ROLLBACK 还原，不落盘改动。
 *
 * 只读真实库，唯一写操作是事务内的临时 DELETE 且必 ROLLBACK。
 * 不是 run_all_tests 的常规用例（依赖真实库），由验收方单独执行。
 *
 * 用法：node scripts/verify_capital_flow_backfill_ac2.js
 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { getDb } = require(path.join(ROOT, 'lib', 'db'));
const ledger = require(path.join(ROOT, 'lib', 'capitalFlowLedger'));
const CF = require(path.join(ROOT, 'lib', 'capitalFlow'));

const AS_OF = '2026-12-04';
const SYMBOLS = ['sh601318', 'sh600909', 'sz000783', 'sh600460', 'sh688289', 'sh603288', 'sz000902', 'sh603014'];

let pass = 0;
let fail = 0;
function ok(c, name) {
  if (c) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}

function windowRows(symbol, asOf) {
  // 取截至 asOf 的合并行；AC-2 的「asOf=12-04」即当前库内最后一天
  const all = ledger.getDaysMerged(symbol, 60).filter(r => r.date <= asOf);
  return all;
}

function main() {
  const db = getDb();
  console.log(`[AC-2] 真实库双态验证　asOf=${AS_OF}`);
  console.log(`      DB: ${path.join(ROOT, 'data', 'stock_analyzer.db')}\n`);

  const total = db.prepare("SELECT COUNT(*) AS n FROM capital_flow_daily WHERE source LIKE 'external-manual%'").get().n;
  console.log(`库内 external 行合计：${total}\n`);

  console.log('[主态] 601318 中国平安');
  const rows318 = windowRows('sh601318', AS_OF);
  const sum318 = CF.summarizeMoneyFlow(rows318);
  const s20 = sum318.summary['20d'];
  const cov318 = ledger.getExternalCoverage('sh601318');
  ok(rows318.length === 20, `合并 20 个交易日（实际 ${rows318.length}）`);
  ok(!!s20, 'summary.20d 存在（解耦后不再被 netAmount 拖死）');
  ok(s20 && typeof s20.mainNet === 'number' && s20.mainNet !== 0, `20 日 mainNet 有值（${s20 && s20.mainNet} 亿）`);
  ok(s20 && s20.netAmount === null, `20 日 netAmount=null（新浪四档仅 12-04 一天，设计内）`);
  ok(s20 && s20.direction === null, '20 日 direction=null（净额缺不编方向）');
  ok(s20 && s20.mainNetAvailable === true, '20 日 mainNetAvailable=true');
  ok(s20 && s20.netAmountAvailable === false, '20 日 netAmountAvailable=false');
  ok(s20 && s20.actualDays === 20, `actualDays=20（实际 ${s20 && s20.actualDays}）`);
  ok(cov318.days === 20, `覆盖天数=20（实际 ${cov318.days}）`);
  ok(cov318.firstDate === '2026-11-09' && cov318.lastDate === '2026-12-04',
    `覆盖 ${cov318.firstDate} ~ ${cov318.lastDate}`);
  ok(cov318.hasMain === true, 'hasMain=true');
  const approxRows = rows318.filter(r => r.approx === true).length;
  ok(approxRows === 20, `601318 20 行全部带 approx 标志（实际 ${approxRows}）`);

  console.log('\n[主态] 其余 7 只（四档 0 天，同规则）');
  for (const sym of SYMBOLS) {
    if (sym === 'sh601318') continue;
    const rs = windowRows(sym, AS_OF);
    const s = CF.summarizeMoneyFlow(rs).summary['20d'];
    const netDays = rs.filter(r => r.netAmount != null).length;
    ok(rs.length === 20, `${sym} 合并 20 行（实际 ${rs.length}）`);
    ok(!!s && typeof s.mainNet === 'number', `${sym} 20 日 mainNet 有值（${s && s.mainNet} 亿）`);
    ok(!!s && s.netAmount === null, `${sym} 20 日 netAmount=null（四档 ${netDays} 天）`);
  }

  console.log('\n[第二态] 事务内临时剔除任一 external 行 → 该期 mainNet=null（验后 ROLLBACK）');
  const beforeCount = db.prepare("SELECT COUNT(*) AS n FROM capital_flow_daily WHERE symbol='sh601318' AND source LIKE 'external-manual%'").get().n;
  let rolledBack = false;
  try {
    db.exec('BEGIN');
    // 选 12-04：那天同时有 sina 行，剔除 external 后日期仍在并集里 → 20 天窗口不被打破，
    // 能精确验「缺一天 → 该期 mainNet=null」，而不是「窗口整体不成立」。
    const del = db.prepare("DELETE FROM capital_flow_daily WHERE symbol='sh601318' AND trade_date='2026-12-04' AND source LIKE 'external-manual%'").run();
    ok(del.changes === 1, `事务内删除 1 行（实际 ${del.changes}）`);
    const rs = ledger.getDaysMerged('sh601318', 60).filter(r => r.date <= AS_OF);
    ok(rs.length === 20, `窗口仍为 20 天（sina 撑住 12-04，实际 ${rs.length}）`);
    const s = CF.summarizeMoneyFlow(rs).summary['20d'];
    ok(!!s, '20 日窗口仍满位，summary.20d 存在');
    ok(s && s.mainNet === null, `剔除后 20 日 mainNet=null（实际 ${s && s.mainNet}）`);
    ok(rs.filter(r => r.mainNet != null).length === 19, `仅 19 天主力（实际 ${rs.filter(r => r.mainNet != null).length}）`);
    // 满位守卫另一面：若剔除的是只有 external 的那天，窗口整体缺位 → 该期根本不输出
    const del2 = db.prepare("DELETE FROM capital_flow_daily WHERE symbol='sh601318' AND trade_date='2026-11-20' AND source LIKE 'external-manual%'").run();
    ok(del2.changes === 1, `再删 11-20（该日仅 external，实际 ${del2.changes}）`);
    const rs2 = ledger.getDaysMerged('sh601318', 60).filter(r => r.date <= AS_OF);
    ok(rs2.length === 19, `窗口降为 19 天（实际 ${rs2.length}）`);
    ok(!CF.summarizeMoneyFlow(rs2).summary['20d'], '窗口不满位 → 20 日条目不输出（满位守卫生效）');
  } catch (e) {
    fail += 1;
    console.error('  ✗ 第二态执行异常:', e && e.message);
  } finally {
    try { db.exec('ROLLBACK'); rolledBack = true; } catch (_) { void _; }
  }
  const afterCount = db.prepare("SELECT COUNT(*) AS n FROM capital_flow_daily WHERE symbol='sh601318' AND source LIKE 'external-manual%'").get().n;
  ok(rolledBack, '事务已 ROLLBACK');
  ok(afterCount === beforeCount, `行数还原（${beforeCount} → ${afterCount}）`);
  const recheck = CF.summarizeMoneyFlow(ledger.getDaysMerged('sh601318', 60).filter(r => r.date <= AS_OF)).summary['20d'];
  ok(recheck && typeof recheck.mainNet === 'number', `还原后 20 日 mainNet 又有值（${recheck && recheck.mainNet} 亿）`);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main();
