'use strict';
/**
 * 第 23 条 20261206a：资金回补前端静态断言（07 v4 AC-7a + AC-10 + AC-8 阈值唯一）。
 *
 * 只做源码级断言，零网络、零真实库写入；行为证据由
 *   scripts/test_capital_flow_merge.js（八用例，AC-9）
 *   scripts/verify_capital_flow_backfill_ac2.js（真实库双态，AC-2）
 * 提供，本文件只守「前端到底有没有按方案接线」。
 *
 * 断言清单：
 *   ① 服务端产出 mainNetMeta
 *   ② mainNetMeta 含 tierSource 与 mainSource 两个**独立**字段（AC-10）
 *   ③ 未满窗口显式渲染 `--`（不是 0、不是空串）
 *   ④ 主力列/文案出现「外部回补」标识
 *   ⑤ 个股页 app.js 也带「外部回补」，不再是 pending-backfill 裸状态
 *   ⑥ 资金量能表出现「主力」列（四列表：周期/全单净额/主力净额/方向）
 *   ⑦ 防呆阈值在代码内只有一处定义（AC-8：杜绝两处常量漂移）
 *
 * @test-scope: local
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(condition, name) {
  if (condition) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}
function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

console.log('\n[第 23 条] 资金回补前端静态断言\n');

const cf = read('lib/capitalFlow.js');
const cc = read('public/js/capitalCharts.js');
const app = read('public/js/app.js');
const importer = read('scripts/import_capital_flow_backfill.js');

// ① 服务端产出 mainNetMeta
ok(/mainNetMeta\s*=/.test(cf), '① analyzeCapitalFlow 产出 mainNetMeta');
ok(/mainNetAvailable/.test(cf), '① 同时给出 mainNetAvailable 布尔（供前端区分缺数原因）');

// ② 九字段里的两个溯源字段必须独立存在
ok(/tierSource\s*:/.test(cf), '② mainNetMeta.tierSource 存在（四档来源=sina）');
ok(/mainSource\s*:/.test(cf), '② mainNetMeta.mainSource 存在（主力来源=external）');

// ③ 未满窗口渲染 --
ok(cc.includes('--（未满'), '③ 未满窗口显式渲染 `--（未满 … 日窗口…）`');
ok(!/actualDays[\s\S]{0,40}?\?\s*0\s*:/.test(cc), '③ 未满窗口不拿 0 冒充（不把缺数渲染成 0）');

// ④ 「外部回补」标识
ok(cc.includes('外部回补'), '④ capitalCharts 主力列/说明含「外部回补」标识');
ok(cc.includes('·近似'), '④ 近似源带「·近似」角标（601318 近似行可辨认）');

// ⑤ 个股页待回填文案已替换
ok(app.includes('外部回补'), '⑤ 个股页 app.js 资金量能展示含「外部回补」');
ok(!/近20日主力：pending-backfill/.test(app), '⑤ 个股页不再出现 pending-backfill 裸状态');

// ⑥ 四列表带主力列
ok(/主力净额/.test(cc), '⑥ 资金量能表含「主力净额」列');

// ⑦ 阈值唯一
const guardDefs = (importer.match(/const\s+GUARD_TOLERANCE_YUAN\s*=/g) || []).length;
ok(guardDefs === 1, `⑦ 防呆阈值 GUARD_TOLERANCE_YUAN 仅一处定义（实际 ${guardDefs} 处）`);
const hardcoded = (importer.match(/1_?500_?000/g) || []).length;
ok(hardcoded <= 1, `⑦ 代码内无第二处 150 万裸字面量（实际 ${hardcoded} 处，含常量自身）`);

console.log(`\n通过 ${pass} / 失败 ${fail}\n`);
process.exit(fail === 0 ? 0 : 1);
