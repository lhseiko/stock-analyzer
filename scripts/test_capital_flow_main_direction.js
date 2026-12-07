'use strict';
/**
 * 第 25 条 20261206c：资金方向列双口径 —— 主力方向字段与两列渲染断言（AC-1 ~ AC-4）
 *
 * 覆盖（编号与 07 v1 §二 AC 总表一一对应）：
 *   AC-1  三值边界：mainNet null / 0 / 正 / 负 → null / null / 净流入 / 净流出（summary + recent5 双侧）
 *         —— 判据必须按「换算后显示值」，故 30 万元这种小额日换算成 0.00 后必须是 null
 *   AC-2  前端双列四组合：双有 / 全单缺+主力有 / 双缺 / 未满窗口两列一致
 *   AC-3  fallback：旧结构（无 mainDirection 字段）→ 按 mainNet 符号自判，与正式字段逐字同义
 *   AC-4  静态：5 列（「全单方向」+「主力方向」）、title 口径标注在位、无新增角标、direction 语义未动
 *
 * 设计说明：本条不改 direction 语义（仍=全单方向，第 23 条 v4 档）。因此本文件同时断言
 * 「direction 在主力有值、全单缺时仍为 null/无数据」——防止有人为了补方向顺手改了 direction。
 *
 * @test-scope: local
 */
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `sa_cf25_${process.pid}_${Date.now()}.db`);
process.env.SA_DB_PATH = TMP_DB;

const root = path.join(__dirname, '..');
const CF = require(path.join(root, 'lib', 'capitalFlow'));

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.error(`  ✗ ${name}`); }
}
function read(rel) { return fs.readFileSync(path.join(root, rel), 'utf8'); }

const cc = read('public/js/capitalCharts.js');

// 构造 5 行账本（summarizeMoneyFlow 的 5d 需要满位 5 行；全部同为 null 时该指标整期 null）
const rows = (mains, nets) => mains.map((m, i) => ({
  date: `2026-11-${String(20 + i).padStart(2, '0')}`,
  mainNet: m,
  netAmount: nets ? nets[i] : null,
}));

console.log('=== AC-1 三值边界（summary 侧）===');
{
  // ① 全负 → 净流出
  const s = CF.summarizeMoneyFlow(rows([-3e8, -2e8, -1e8, -2e8, -1e8])).summary['5d'];
  ok(s.mainDirection === '净流出', `全负 → 净流出（实际 ${s.mainDirection}，mainNet=${s.mainNet}）`);
  ok(s.mainNet === -9, `合计 −9 亿（实际 ${s.mainNet}）`);

  // ② 全正 → 净流入
  const s2 = CF.summarizeMoneyFlow(rows([3e8, 2e8, 1e8, 2e8, 1e8])).summary['5d'];
  ok(s2.mainDirection === '净流入', `全正 → 净流入（实际 ${s2.mainDirection}，mainNet=${s2.mainNet}）`);

  // ③ 合计正好 0 → null（0 亿既非流入也非流出，宁空勿编）
  const s3 = CF.summarizeMoneyFlow(rows([-3e8, -2e8, 0, 2e8, 3e8])).summary['5d'];
  ok(s3.mainNet === 0 && s3.mainDirection === null,
    `合计 0 亿 → mainDirection=null（实际 mainNet=${s3.mainNet}，mainDirection=${s3.mainDirection}）`);

  // ④ 合计 30 万元（0.003 亿）→ 显示值 0.00 → null（本条最关键的边界：按显示值判，不是按原始元值）
  const s4 = CF.summarizeMoneyFlow(rows([0, 0, 0, 0, 300000])).summary['5d'];
  ok(s4.mainNet === 0 && s4.mainDirection === null,
    `合计 30 万元 → 显示 0.00 且 mainDirection=null（实际 mainNet=${s4.mainNet}，mainDirection=${s4.mainDirection}）`);
  ok(!(s4.mainDirection === '净流入'), '小额日不得出现「数值 0.00 却写净流入」的自相矛盾');

  // ⑤ 缺一天 → 整期 null（沿用 sumOf 满位语义，绝不部分和）
  const s5 = CF.summarizeMoneyFlow(rows([3e8, 2e8, 1e8, 2e8, undefined])).summary['5d'];
  ok(s5.mainNet === null && s5.mainDirection === null,
    `缺一天 → mainNet/mainDirection 均 null（实际 ${s5.mainNet}/${s5.mainDirection}）`);

  // ⑥ direction 语义未动：主力齐、全单缺 → direction 仍 null
  ok(s.direction === null, `全单缺时 direction 仍 null（实际 ${s.direction}）——第 23 条 v4 档不破`);
  ok(s.netAmountAvailable === false && s.mainNetAvailable === true, '两个可用性标记各说各的（解耦语义保持）');
}

console.log('\n=== AC-1 三值边界（recent5 侧）===');
{
  const r = CF.summarizeMoneyFlow(rows([1e8, -1e8, 0, 300000, -5.4e7], [null, null, null, null, -5.4e7])).recent5;
  ok(r.length === 5, `recent5 5 行（实际 ${r.length}）`);
  ok(r[0].mainDirection === '净流入' && r[0].mainNet === 1, `第1行 +1 亿 → 净流入（实际 ${r[0].mainNet}/${r[0].mainDirection}）`);
  ok(r[1].mainDirection === '净流出' && r[1].mainNet === -1, `第2行 −1 亿 → 净流出（实际 ${r[1].mainNet}/${r[1].mainDirection}）`);
  ok(r[2].mainNet === 0 && r[2].mainDirection === null, `第3行 0 → mainDirection=null（实际 ${r[2].mainDirection}）`);
  ok(r[3].mainNet === 0 && r[3].mainDirection === null, `第4行 30 万元换算 0.00 → null（实际 ${r[3].mainNet}/${r[3].mainDirection}）`);
  ok(r[4].mainDirection === '净流出', `第5行 −0.54 亿 → 净流出（实际 ${r[4].mainDirection}）`);
  // 词汇：主力方向用「净流入/净流出」，不得沿用 recent5 direction 的「流入/流出」
  ok(r.every(x => x.mainDirection === null || x.mainDirection === '净流入' || x.mainDirection === '净流出'),
    'mainDirection 词汇统一为「净流入/净流出」（不混用「流入/流出」）');
  // direction 一字未动
  ok(r[0].direction === '无数据' && r[4].direction === '流出',
    `direction 词汇与语义未动（实际 ${r[0].direction} / ${r[4].direction}）`);
}

console.log('\n=== AC-3 fallback 行为（旧结构无 mainDirection 字段）===');
{
  const start = cc.indexOf('const mainDirOf = (v) =>');
  const end = cc.indexOf('const mainDirCellOf');
  ok(start > 0 && end > start, '能从 capitalCharts.js 定位到 mainDirOf / mainDirOfRow 定义区间');
  const snippet = (start > 0 && end > start) ? cc.slice(start, end) : '';
  let fn = null;
  try { fn = new Function(snippet + '\nreturn { mainDirOf, mainDirOfRow };')(); } catch (e) { /* 下面断言会失败 */ }
  ok(!!fn, '前端两个方向函数可被独立执行（不是只靠正则看源码）');
  if (fn) {
    const { mainDirOf, mainDirOfRow } = fn;
    ok(mainDirOf(1.5) === '净流入' && mainDirOf(-1.5) === '净流出', 'mainDirOf 正负分支正确');
    ok(mainDirOf(0) === null && mainDirOf(-0) === null, 'mainDirOf 0 与 −0 均为 null');
    ok(mainDirOf(null) === null && mainDirOf(undefined) === null && mainDirOf(NaN) === null, 'mainDirOf 非数均为 null');
    // 旧结构：无字段 → 按 mainNet 符号兜底
    ok(mainDirOfRow({ mainNet: 2.1 }) === '净流入', '旧结构 mainNet=+2.1 → 净流入（fallback）');
    ok(mainDirOfRow({ mainNet: -2.1 }) === '净流出', '旧结构 mainNet=−2.1 → 净流出（fallback）');
    ok(mainDirOfRow({ mainNet: 0 }) === null, '旧结构 mainNet=0 → null');
    ok(mainDirOfRow({ mainNet: null }) === null, '旧结构 mainNet=null → null');
    // 新结构：正式字段优先，且显式 null 不得被 mainNet 覆盖（0 值场景）
    ok(mainDirOfRow({ mainNet: 5, mainDirection: null }) === null,
      '正式字段显式 null 优先，不被 mainNet=+5 覆盖（0 值场景不回流）');
    ok(mainDirOfRow({ mainNet: 5, mainDirection: '净流出' }) === '净流出', '正式字段有值就信它');
    ok(mainDirOfRow(null) === null, '空对象入参不崩、返回 null');
  }
  ok(/Object\.prototype\.hasOwnProperty\.call\(o, 'mainDirection'\)/.test(cc),
    'fallback 用 hasOwnProperty 判字段存在性（不能用 || 判断，否则显式 null 会被误兜底）');
}

console.log('\n=== AC-2 / AC-4 前端双列静态断言 ===');
{
  // 两处表头（周期表 + 5 日明细）均 3 列：主力净额 + 主力方向，不再有全单两列（第27条）
  const hdr = cc.match(/cap-table-header"><span>周期<\/span>[\s\S]*?<\/div>/);
  ok(!!hdr && /主力方向/.test(hdr[0]) && !/全单方向/.test(hdr[0]), '周期表表头含「主力方向」、不含「全单方向」（第27条单列化）');
  ok(!!hdr && (hdr[0].match(/<span>/g) || []).length === 3, `周期表表头 3 个 <span>（实际 ${hdr && (hdr[0].match(/<span>/g) || []).length}）`);

  const hdr2 = cc.match(/cap-table-header"><span>日期<\/span>[\s\S]*?<\/div>/);
  ok(!!hdr2 && /主力方向/.test(hdr2[0]) && !/全单方向/.test(hdr2[0]), '5 日明细表表头含「主力方向」、不含「全单方向」（第27条单列化）');
  ok(!!hdr2 && (hdr2[0].match(/<span>/g) || []).length === 3, `明细表表头 3 个 <span>（实际 ${hdr2 && (hdr2[0].match(/<span>/g) || []).length}）`);

  // 旧的单列「方向」必须消失（防止只加新列、旧列还留着）
  ok(!/<span>方向<\/span>/.test(cc), '旧单列「方向」已不存在（不会同一行出现两个方向列）');

  // 未满窗口：单列化后只写一处「未满窗口」，不再两列同写（第27条）
  ok(/未满窗口<\/span><\/div>/.test(cc) && !/未满窗口<\/span><span style="\$\{mutedStyle\}">未满窗口/.test(cc),
    '未满窗口分支只写一处「未满窗口」（单列化，不再两列同写）');

  // 主力方向列必须带口径 title，且不挂角标
  ok(/主力净额为 0，方向无意义/.test(cc), '主力方向为 0 时 title 说明「为 0」而非「无数据」');
  ok(/该窗口主力数据不齐/.test(cc) && /该日主力无回补数据/.test(cc), '主力缺数时 title 区分窗口不齐 / 当日无回补');
  const mainDirBlock = cc.slice(cc.indexOf('const mainDir = mainDirOfRow(data)'), cc.indexOf("${dirCell}${mainDirCell}</div>"));
  ok(/title="口径=外部回补（东方财富网页人工抄录），非新浪四档"/.test(mainDirBlock),
    '主力方向列带口径 title（与主力净额列同源措辞）');
  ok(!/mainBadge/.test(mainDirBlock), '主力方向列不重复挂 mainBadge 角标（同行双角标是噪音）');

  // 着色：红涨绿跌，方向词按符号走既有 cap-pos / cap-neg
  ok(/\$\{mainDir === '净流入' \? 'cap-pos' : 'cap-neg'\}/.test(cc), '主力方向着色走既有 cap-pos / cap-neg（红涨绿跌）');

  // 全单两列已裁：代码中不再渲染 data.direction，也不再保留 dirClass（第27条）
  ok(!/const dirCell = /.test(cc) && !/data\.direction/.test(cc), '代码中不再渲染 data.direction 到表格（全单方向列已删，第27条）');
  ok(!/const dirClass = /.test(cc) && !/\$\{dirClass\}/.test(cc), '明细行不再含全单方向 cell（dirClass 变量与用法均已删，第27条）');
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
