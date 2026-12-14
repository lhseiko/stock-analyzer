'use strict';
/**
 * 第 62 条守卫：数据到位对账 + 告警条件 + 自愈幂等/预算（零网络、零业务 AI）。
 * 9 夹具 F1–F9，严格对应 07-最终方案 §四。
 * 运行：node scripts/test_data_arrival.js
 *
 * 库隔离：本守卫把 SA_DB_PATH 指到 tmp 下的临时库，自建两张最小表，
 * 跑完 closeDb + 删文件——不碰生产 data/stock_analyzer.db（比 T62 前缀行更干净，见 progress 偏离披露）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TMP_DB = path.join(ROOT, 'tmp', 't62_data_arrival.db');
fs.mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });
for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) {
  try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { void e; }
}
process.env.SA_DB_PATH = TMP_DB;

let pass = 0;
let fail = 0;
function ok(condition, name) {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); } else { fail += 1; console.error(`  ✗ ${name}`); }
}

const db = require(path.join(ROOT, 'lib', 'db')).getDb();
db.exec(`CREATE TABLE IF NOT EXISTS daily_bars (
  symbol TEXT NOT NULL, trade_date TEXT NOT NULL, open REAL, high REAL, low REAL, close REAL,
  volume REAL, amount REAL, turnover REAL, volume_unit TEXT, source TEXT NOT NULL,
  fetched_at TEXT, status TEXT, amount_estimated INTEGER, turnover_estimated INTEGER, amount_basis TEXT,
  PRIMARY KEY (symbol, trade_date, source)
);`);
db.exec(`CREATE TABLE IF NOT EXISTS capital_flow_daily (
  symbol TEXT NOT NULL, trade_date TEXT NOT NULL, source TEXT NOT NULL, caliber TEXT,
  super_large_net REAL, large_net REAL, medium_net REAL, small_net REAL, net_amount REAL,
  fetched_at TEXT, status TEXT, main_net REAL,
  PRIMARY KEY (symbol, trade_date, source)
);`);

const TODAY = '2026-12-14';   // 周一
const FRI = '2026-12-11';     // 上一交易日
const insBar = db.prepare('INSERT OR REPLACE INTO daily_bars (symbol, trade_date, close, volume, source) VALUES (?,?,?,?,?)');
const insFlow = db.prepare('INSERT OR REPLACE INTO capital_flow_daily (symbol, trade_date, source, net_amount) VALUES (?,?,?,?)');

const EIGHT = ['600001', '600002', '600003', '600004', '600005', '600006', '600007', '600008'];
const FIVE = ['600001', '600002', '600003', '600004', '600005'];

// F1/F2 夹具：8 只都在周五（及更早 5 天）有根（历史行数 ≥5 才不会落进新标的宽限），当日只写 5 只
// 注意：capital_flow_daily 的 symbol 存腾讯格式（sh600001），与 daily_bars 的 6 位不同 —— F2b 专测这条映射
const HIST_DATES = ['2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', FRI];
for (const s of EIGHT) {
  for (const d of HIST_DATES) {
    insBar.run(s, d, 10, 1000, 'ths');
    insFlow.run(`sh${s}`, d, 'sina-ledger', 1.1);
  }
}
for (const s of FIVE) {
  insBar.run(s, TODAY, 10, 1000, 'ths');
  insFlow.run(`sh${s}`, TODAY, 'sina-ledger', 1.2);
}
// F2：同一只当日再写一行腾讯源 → DISTINCT 后仍只算 1 只
insBar.run('600001', TODAY, 10, 900, 'tencent');
// F4：新标的（总行数 3 < 5），当日不写 → 必须被宽限过滤
for (const d of ['2026-11-26', '2026-11-27', '2026-11-28']) insBar.run('600009', d, 10, 1000, 'ths');

const dataArrival = require(path.join(ROOT, 'lib', 'dataArrival'));
const { asOfTradingDate } = require(path.join(ROOT, 'lib', 'cnTradingCalendar'));

console.log('\n[F1] 基础对账：8 只当日只写 5 只 → missing 恰为其余 3 只');
const f1 = dataArrival.arrivalOf('daily_bars', { symbols: EIGHT, dueDate: TODAY });
ok(f1.expected === 8, `expected=8（实际 ${f1.expected}）`);
ok(f1.present === 5, `present=5（实际 ${f1.present}）`);
ok(f1.missing.length === 3 && f1.missing.join(',') === '600006,600007,600008', `missing=[${f1.missing.join(',')}]`);
ok(f1.ok === false, 'ok=false');

console.log('\n[F2] 同日多源：600001 当日 ths+tencent 两行只算 1 只');
const dup = db.prepare('SELECT COUNT(*) AS n FROM daily_bars WHERE symbol=? AND trade_date=?').get('600001', TODAY).n;
ok(dup === 2, `库里确有 2 行（实际 ${dup}）`);
ok(f1.present === 5, 'present 未被多源撑大（仍 5）');

console.log('\n[F2b] symbol 形态映射：主力表存 sh600001，入参 6 位也要能对上');
const flowHit = dataArrival.arrivalOf('capital_flow_daily', { symbols: ['600001'], dueDate: TODAY });
ok(flowHit.present === 1 && flowHit.ok === true, `6 位代码查到主力当日行（present=${flowHit.present}）`);
const flowMiss = dataArrival.arrivalOf('capital_flow_daily', { symbols: ['600006'], dueDate: TODAY });
ok(flowMiss.missing.join(',') === '600006', `缺的仍回原始 6 位（[${flowMiss.missing.join(',')}]）`);
ok(dataArrival.toStorageSymbol('000902', 'capital_flow_daily') === 'sz000902', '深市映射 sz000902');
ok(dataArrival.toStorageSymbol('600460', 'daily_bars') === '600460', '日K表保持 6 位不改');

console.log('\n[F3] 非交易日回落：asOfTradingDate(周六) = 周五，库有周五 → ok');
ok(asOfTradingDate('2026-12-12') === FRI, `asOfTradingDate('2026-12-12') = ${asOfTradingDate('2026-12-12')}`);
const f3 = dataArrival.arrivalOf('daily_bars', { symbols: EIGHT, dueDate: FRI });
ok(f3.ok === true && f3.missing.length === 0, '周五 8 只齐 → ok=true、不误报');

console.log('\n[F4] 新标的宽限：600009 总行数 3 < 5，当日不写 → 不进 missing');
const f4 = dataArrival.arrivalOf('daily_bars', { symbols: ['600009'], dueDate: TODAY });
ok(f4.missing.length === 0, `missing 为空（实际 [${f4.missing.join(',')}]）`);
ok(f4.isNewSymbol && f4.isNewSymbol['600009'] === 3, `isNewSymbol['600009']=3（实际 ${JSON.stringify(f4.isNewSymbol)}）`);

const heal = require(path.join(ROOT, 'lib', 'dailyBarsGapHeal'));
const mkSnap = (missingTotal) => () => ({
  stale: false,
  dueDate: TODAY,
  finalized: true,
  dailyBars: { missingTotal, missing: missingTotal ? ['600006'] : [] },
  capitalFlow: { missingTotal: 0, missing: [] },
});

console.log('\n[F5] 对账不 ok → 触发自愈；注入 spawn 计数断言恰好 1 次');
(async () => {
  let calls = 0;
  const r5 = await heal.healOnce({ snapshot: mkSnap(3), spawn: async () => { calls += 1; return { code: 0 }; } });
  ok(calls === 1, `spawn 调用 1 次（实际 ${calls}）`);
  ok(r5.action === 'ran' && r5.attempt === 1, `action=ran / attempt=1（实际 ${r5.action}/${r5.attempt}）`);

  console.log('\n[F6] 库已齐 → healOnce 不 spawn（skip 优先于补）');
  let calls6 = 0;
  const r6 = await heal.healOnce({ snapshot: mkSnap(0), spawn: async () => { calls6 += 1; return { code: 0 }; } });
  ok(calls6 === 0, `spawn 调用 0 次（实际 ${calls6}）`);
  ok(r6.action === 'skip', `action=skip（实际 ${r6.action}）`);

  console.log('\n[F7] 查库异常 → snapshot.stale=true，且不抛给调用方');
  const brokenDb = { prepare() { throw new Error('db closed'); } };
  let threw = false;
  let snap7 = null;
  try { snap7 = dataArrival.snapshot({ db: brokenDb }); } catch (e) { threw = true; }
  ok(threw === false, 'snapshot 未抛异常');
  ok(!!(snap7 && snap7.stale === true && snap7.reason), `stale=true 且有 reason（${snap7 && snap7.reason}）`);

  console.log('\n[F8] 预算截断 + 拿锁跳过不重试');
  // 预算 1500ms、退避 1000/2000/4000：第 2 次能等，第 3 次等不起 → 截断为 2 次
  const t8 = Date.now();
  let calls8 = 0;
  const r8 = await heal.healOnce({
    snapshot: mkSnap(2), totalBudgetMs: 1500, retryDelays: [1000, 2000, 4000],
    spawn: async () => { calls8 += 1; return { code: 1 }; },
  });
  const elapsed8 = Date.now() - t8;
  ok(r8.action === 'failed', `action=failed（实际 ${r8.action}）`);
  ok(calls8 === 2, `预算 1500ms 下只跑 2 次（实际 ${calls8}）`);
  ok(elapsed8 < 2500, `总耗时 ${elapsed8}ms 未突破预算量级`);
  let calls8b = 0;
  const r8b = await heal.healOnce({ snapshot: mkSnap(2), spawn: async () => { calls8b += 1; return { code: 2 }; } });
  ok(r8b.action === 'locked', `锁被占 action=locked（实际 ${r8b.action}）`);
  ok(calls8b === 1, `拿锁失败不重试（实际 ${calls8b} 次）`);

  console.log('\n[F9] 长期停牌抑制：单只连续 5 日都缺 → 不亮橙条');
  ok(dataArrival.shouldAlert(['600001'], { history5Days: { 600001: [true, true, true, true, true] } }) === false, '单只长期停牌 → false');
  ok(dataArrival.shouldAlert(['600001', '600002']) === true, '当日 ≥2 只缺 → true（紧急路径）');
  ok(dataArrival.shouldAlert(['600001'], { prevDayMissing: ['600001'] }) === true, '单只连续 2 日缺 → true（持续路径）');
  ok(dataArrival.shouldAlert([], {}) === false, '无缺 → false');
  ok(dataArrival.shouldAlert(['600001'], { history5Days: { 600001: [true, true, true] } }) === false, '不足 5 日历史不算长期停牌、单只也不报');

  console.log('\n[附加] 定稿线：15:40 前不亮灯');
  const early = dataArrival.isFinalized(TODAY, new Date('2026-12-14T10:00:00+08:00'));
  const late = dataArrival.isFinalized(TODAY, new Date('2026-12-14T16:00:00+08:00'));
  const weekend = dataArrival.isFinalized(FRI, new Date('2026-12-12T10:00:00+08:00'));
  ok(early === false, '交易日 10:00 → 未定稿');
  ok(late === true, '交易日 16:00 → 已定稿');
  ok(weekend === true, '非交易日的 dueDate 视为已定稿');

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  try { require(path.join(ROOT, 'lib', 'db')).closeDb(); } catch (e) { void e; }
  for (const f of [TMP_DB, `${TMP_DB}-wal`, `${TMP_DB}-shm`]) {
    try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) { void e; }
  }
  process.exitCode = fail === 0 ? 0 : 1;
})().catch((e) => {
  console.error('守卫异常:', (e && e.stack) || e);
  process.exitCode = 1;
});
