'use strict';
/**
 * 第 23 条 20261206a：资金回补「字段级溯源合并 + 满位守卫」八用例（07 v4 AC-9）。
 *
 * 覆盖内容（编号与 07 v4「新增/扩展测试」节一一对应）：
 *   ① 同日双源合并：四档取 sina、主力取 external
 *   ② 仅 sina 行：mainNet 缺（且**不得**用「超大+大」回退顶上）
 *   ③ 仅 external 行：四档缺（不得拿东财四档闭合值 0 冒充新浪净额）
 *   ④ 平安近似标志随行带出
 *   ⑤ 缺任一天 → 该期主力整期 null
 *   ⑥ 重复导入空值不抹已有值（COALESCE）
 *   ⑦ mainNet 满位只看 main_net 非空，不因整行非空放行
 *   ⑧【v4 新增】netAmount 缺天但 mainNet 齐 → netAmount=null、direction=null、四档 null，
 *      mainNet 独立出值且 actualDays 照常
 *
 * 全部纯桩 + 临时库，零网络、零真实库写入。
 *
 * @test-scope: local
 */
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `sa_cf_merge_${process.pid}_${Date.now()}.db`);
process.env.SA_DB_PATH = TMP_DB;

const root = path.join(__dirname, '..');
const ledger = require(path.join(root, 'lib', 'capitalFlowLedger'));
const CF = require(path.join(root, 'lib', 'capitalFlow'));

let pass = 0;
let fail = 0;
function ok(condition, name) {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}

// 20 个真实交易日（与回补 CSV 同一窗口）
const DATES20 = [
  '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13',
  '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20',
  '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27',
  '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04',
];

function sinaRow(symbol, date, { sl = 1000, lg = 2000, md = -500, sm = -2500, net = 3000 } = {}) {
  return ledger.upsertDay({
    symbol, tradeDate: date, source: 'sina', caliber: 'sina-r0r1r2r3',
    superLargeNet: sl, largeNet: lg, mediumNet: md, smallNet: sm,
    netAmount: net, mainNet: null,
  });
}
function extRow(symbol, date, mainNet, { approx = false, sl = -300, lg = 300, md = 0, sm = 0 } = {}) {
  return ledger.upsertDay({
    symbol, tradeDate: date,
    source: approx ? 'external-manual-approx' : 'external-manual',
    caliber: approx ? 'em-main-4tier-approx' : 'em-main-4tier',
    superLargeNet: sl, largeNet: lg, mediumNet: md, smallNet: sm,
    netAmount: null, mainNet,
  });
}

function main() {
  console.log('[23] ① 同日双源合并：四档取 sina、主力取 external');
  sinaRow('T001', '2026-12-01', { sl: 1000, lg: 2000, md: -500, sm: -2500, net: 3000 });
  extRow('T001', '2026-12-01', 5000);
  let rows = ledger.getDaysMerged('T001', 60);
  ok(rows.length === 1, `合并后 1 行（实际 ${rows.length}）`);
  ok(rows[0] && rows[0].netAmount === 3000, `四档净额取 sina（实际 ${rows[0] && rows[0].netAmount}）`);
  ok(rows[0] && rows[0].mainNet === 5000, `主力取 external（实际 ${rows[0] && rows[0].mainNet}）`);
  ok(rows[0] && rows[0].tierSource === 'sina', `tierSource=sina（实际 ${rows[0] && rows[0].tierSource}）`);
  ok(rows[0] && rows[0].mainSource === 'external-manual', `mainSource=external-manual（实际 ${rows[0] && rows[0].mainSource}）`);

  console.log('\n[23] ② 仅 sina 行：mainNet 缺，且禁止用「超大+大」回退');
  sinaRow('T002', '2026-12-01', { sl: 9999999, lg: 8888888 });
  rows = ledger.getDaysMerged('T002', 60);
  ok(rows[0] && rows[0].mainNet === null, `mainNet 为 null（实际 ${rows[0] && rows[0].mainNet}）`);
  ok(rows[0] && (rows[0].superLargeNet + rows[0].largeNet) !== rows[0].mainNet, '未被「超大单+大单」冒充');
  ok(rows[0] && rows[0].mainSource === null, `mainSource 为 null（实际 ${rows[0] && rows[0].mainSource}）`);

  console.log('\n[23] ③ 仅 external 行：四档缺，不拿东财闭合值 0 冒充');
  extRow('T003', '2026-12-01', -4000);
  rows = ledger.getDaysMerged('T003', 60);
  ok(rows[0] && rows[0].mainNet === -4000, `主力有值（实际 ${rows[0] && rows[0].mainNet}）`);
  ok(rows[0] && rows[0].netAmount === null, `netAmount 为 null（实际 ${rows[0] && rows[0].netAmount}）`);
  ok(rows[0] && rows[0].superLargeNet === null, '四档各列均为 null');
  ok(rows[0] && rows[0].tierSource === null, `tierSource 为 null（实际 ${rows[0] && rows[0].tierSource}）`);

  console.log('\n[23] ④ 平安近似标志随行带出');
  extRow('T004', '2026-12-01', 1234, { approx: true });
  rows = ledger.getDaysMerged('T004', 60);
  ok(rows[0] && rows[0].approx === true, `approx=true（实际 ${rows[0] && rows[0].approx}）`);
  ok(rows[0] && rows[0].mainSource === 'external-manual-approx', `mainSource=approx（实际 ${rows[0] && rows[0].mainSource}）`);

  console.log('\n[23] ⑤ 缺任一天 → 该期主力整期 null');
  // 5 天窗口内第 3 天只有 sina、没有 external
  for (let i = 13; i <= 17; i += 1) {
    sinaRow('T005', DATES20[i], {});
    if (i !== 15) extRow('T005', DATES20[i], 1000);
  }
  rows = ledger.getDaysMerged('T005', 60);
  const s5 = CF.summarizeMoneyFlow(rows).summary['5d'];
  ok(!!s5, '5 日窗口满位，summary.5d 存在');
  ok(s5 && s5.mainNet === null, `缺一天 → 5 日主力 null（实际 ${s5 && s5.mainNet}）`);
  ok(s5 && s5.actualDays === 5, `actualDays=5（实际 ${s5 && s5.actualDays}）`);

  console.log('\n[23] ⑥ 重复导入空值不抹已有值（COALESCE）');
  extRow('T006', '2026-12-01', 7777);
  extRow('T006', '2026-12-01', null); // 模拟重跑误传 null
  rows = ledger.getDaysMerged('T006', 60);
  ok(rows[0] && rows[0].mainNet === 7777, `已有主力值未被 null 抹掉（实际 ${rows[0] && rows[0].mainNet}）`);

  console.log('\n[23] ⑦ mainNet 满位只看 main_net 非空，不因整行非空放行');
  // 5 天 external 行齐全，但其中一天 main_net 为 null（四档有值、整行非空）
  for (let i = 13; i <= 17; i += 1) {
    extRow('T007', DATES20[i], i === 15 ? null : 2000);
  }
  rows = ledger.getDaysMerged('T007', 60);
  ok(rows.filter(r => r.mainNet !== null).length === 4, `只有 4 天 mainNet 非空（实际 ${rows.filter(r => r.mainNet !== null).length}）`);
  const s7 = CF.summarizeMoneyFlow(rows).summary['5d'];
  ok(!!s7, '5 日窗口满位，summary.5d 存在');
  ok(s7 && s7.mainNet === null, `整行非空但 main_net 缺 → 5 日主力 null（实际 ${s7 && s7.mainNet}）`);

  console.log('\n[23] ⑧【v4】netAmount 缺天但 mainNet 齐 → 主力独立出值');
  for (const d of DATES20) extRow('T008', d, 1e8); // 20 天主力齐（每天 1 亿），零天 sina
  rows = ledger.getDaysMerged('T008', 60);
  ok(rows.length === 20, `合并 20 行（实际 ${rows.length}）`);
  const sum8 = CF.summarizeMoneyFlow(rows);
  const s20 = sum8.summary['20d'];
  ok(!!s20, '20 日窗口满位，summary.20d 存在（解耦前会被 netAmount 拖死而缺失）');
  ok(s20 && s20.netAmount === null, `netAmount=null（实际 ${s20 && s20.netAmount}）`);
  ok(s20 && s20.direction === null, `direction=null（实际 ${s20 && s20.direction}）`);
  ok(s20 && s20.superLargeNet === null && s20.largeNet === null && s20.mediumNet === null && s20.smallNet === null,
    '四档全为 null');
  ok(s20 && s20.mainNet === 20, `mainNet 独立出值=20 亿（实际 ${s20 && s20.mainNet} 亿）`);
  ok(s20 && s20.actualDays === 20, `actualDays=20（实际 ${s20 && s20.actualDays}）`);
  ok(s20 && s20.netAmountAvailable === false, 'netAmountAvailable=false');
  ok(s20 && s20.mainNetAvailable === true, 'mainNetAvailable=true');

  console.log('\n[23] 补充：净额单边可用 / 两边都缺的边界');
  // T009 只有 sina 四档、无主力；20 天窗口 mainNet 全缺
  for (const d of DATES20) sinaRow('T009', d, {});
  const s9 = CF.summarizeMoneyFlow(ledger.getDaysMerged('T009', 60)).summary['20d'];
  ok(!!s9 && s9.mainNet === null && s9.netAmount !== null, '净额有值、主力 null（净额单边可用正常输出）');
  ok(!!s9 && s9.direction !== null, `净额可用时 direction 照给（实际 ${s9 && s9.direction}）`);

  console.log('\n[23] 补充：覆盖区间实算，不写死 20');
  const cov = ledger.getExternalCoverage('T008');
  ok(cov.days === 20, `coverage.days=20（实际 ${cov.days}）`);
  ok(cov.firstDate === DATES20[0] && cov.lastDate === DATES20[DATES20.length - 1],
    `覆盖 ${cov.firstDate} ~ ${cov.lastDate} 与插入一致`);
  const covEmpty = ledger.getExternalCoverage('NOT_EXIST');
  ok(covEmpty.days === 0 && covEmpty.firstDate === null, '无 external 行时 days=0、firstDate=null');
}

main();
const code = fail ? 1 : 0;
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.rmSync(TMP_DB + suffix, { force: true }); } catch (_) { void _; }
}
process.exit(code);
