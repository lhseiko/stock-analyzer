#!/usr/bin/env node
/**
 * scripts/audit_judge_matrix.js — 判据 × 样本触发矩阵（任务卡 #064-D）
 * ============================================================================
 * 定位：**只读观测工具**。不修改任何判定逻辑、阈值、权重、取数代码。
 *
 * 回答一个问题：8 只自选股各自被哪些判据决定？哪些判据在样本里从未触发？
 * 哪些只在 1 只股票上触发（可能为该股量身定做）？哪些未接入、缺的是什么级别？
 *
 * 用法：
 *   node scripts/audit_judge_matrix.js                 # 跑全部自选股
 *   node scripts/audit_judge_matrix.js --symbols=601318,688289
 *   node scripts/audit_judge_matrix.js --selftest      # 纯函数自检，不联网
 *   node scripts/audit_judge_matrix.js --dry           # 只打印，不落盘
 *
 * 前置：本地服务需在 3005 端口运行（脚本走 /api/analysis/:symbol 只读接口）。
 * 落盘：data/audit/matrix-YYYYMMDD.json（含矩阵、结论归因、缺口分级、控制台文本快照）
 *
 * ⚠️ 本脚本的结论边界（防止误读）：
 *   - 「样本内零触发」≠ 死判据。可能只是这 8 只里本来没有该问题，需扩样本才能定论。
 *   - 「仅 1 只触发」≠ 过拟合。可能是真实个案，需人工复核该股是否确有该特征。
 *   - 「触发 ≥6 只」≠ 过宽。可能样本整体质量偏低，需与行业基线对照。
 *   本脚本只呈现分布，不下结论；结论由人看表后判断。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'data', 'audit');
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 3005);
const REQ_TIMEOUT_MS = 180000;

// ─────────────────────────────────────────────────────────────
// 1. 判据分类（纯函数，自检覆盖）
// ─────────────────────────────────────────────────────────────
// 门禁判据：Step 1 低估值门禁用。passed=false 的含义是「没命中低估值」，不是「基本面坏」。
// 若与排雷判据混在一张表里，会把「PE 分位 98.7%」误读成风险信号 —— 必须分开。
const GATE_KEYS = new Set([
  'cyclical_pb', 'cyclical_roe',                       // 周期股专用路径
  'pe_percentile', 'pb_percentile', 'industry_compare', // 通用股纵向/横向
  'absolute_valuation',                                 // 绝对阈值
]);
// 参考项：只展示、不参与判定（passed 恒为 null）
const REFERENCE_KEYS = new Set(['ncfo_single', 'capex']);

function classifyJudge(key) {
  if (GATE_KEYS.has(key)) return 'gate';
  if (REFERENCE_KEYS.has(key)) return 'reference';
  return 'screen';
}

/** 单元格语义：✓ 通过 / ✗ 未通过（触发） / — 不适用或仅参考 / · 进入排雷但未返回该判据 / - 门禁未通过，整体未进入排雷 */
function cellOf(ev) {
  if (!ev) return '·';
  if (ev.passed === null || ev.passed === undefined) return '—';
  return ev.passed ? '✓' : '✗';
}

/** 显示宽度：中文与全角符号按 2 列计，保证控制台表格对齐 */
function dw(s) {
  let w = 0;
  for (const ch of String(s)) {
    w += /[\u4e00-\u9fa5\u3000-\u303f\uff00-\uffef]/.test(ch) ? 2 : 1;
  }
  return w;
}
function padW(s, n) {
  const t = String(s);
  return t + ' '.repeat(Math.max(0, n - dw(t)));
}

// ─────────────────────────────────────────────────────────────
// 2. 矩阵构建（纯函数，自检覆盖）
// ─────────────────────────────────────────────────────────────
/**
 * @param {Array<{symbol:string, name:string, status:string, decision:string,
 *                evidence:Array, hardVetoes:Array, deductions:Array,
 *                unavailable:Array, version:string, error?:string}>} records
 */
function buildMatrix(records) {
  const ok = records.filter(r => !r.error && r.valueTrap);
  const symbols = ok.map(r => r.symbol);
  // 门禁未通过的股票根本没跑排雷（引擎在 lowValuationGate 后直接 return），
  // 其缺失的判据必须与「进入排雷但该分支未进」区分开，否则会被误读为取数缺失。
  const statusOf = {};
  for (const r of ok) statusOf[r.symbol] = r.valueTrap.status || r.status || '';

  // 判据全集：按首次出现顺序，保持与引擎 evidence 输出顺序一致（便于对照）
  const order = [];
  const labelOf = {};
  const kindOf = {};
  const cellMap = new Map(); // key → { [symbol]: cell }
  for (const r of ok) {
    const evs = (r.valueTrap.evidence || []);
    for (const ev of evs) {
      if (!ev || !ev.key) continue;
      if (!labelOf[ev.key]) {
        order.push(ev.key);
        labelOf[ev.key] = ev.label || ev.key;
        kindOf[ev.key] = classifyJudge(ev.key);
        cellMap.set(ev.key, {});
      }
      cellMap.get(ev.key)[r.symbol] = cellOf(ev);
    }
  }

  const rows = order.map(key => {
    const raw = cellMap.get(key) || {};
    const cells = {};
    for (const s of symbols) {
      cells[s] = raw[s] || (statusOf[s] === 'NOT_APPLICABLE' ? '-' : '·');
    }
    const cellVals = symbols.map(s => cells[s]);
    const failedIn = symbols.filter(s => cells[s] === '✗');
    const passedIn = symbols.filter(s => cells[s] === '✓');
    const naIn = symbols.filter(s => cells[s] === '—');
    const absentIn = symbols.filter(s => cells[s] === '·');
    const notScreenedIn = symbols.filter(s => cells[s] === '-');
    return {
      key, label: labelOf[key], kind: kindOf[key],
      cells, failedIn, passedIn, naIn, absentIn, notScreenedIn,
      failedCount: failedIn.length,
      passedCount: passedIn.length,
      naCount: naIn.length,
      absentCount: absentIn.length,
      notScreenedCount: notScreenedIn.length,
      judgedCount: failedIn.length + passedIn.length,
    };
  });

  // 每股检验广度：这只股票实际被多少条判据检验过（= ✓+✗ 的排雷判据数）。
  // 这是「标签可信度」的真实分母 —— 门禁未过的是 0，券商会因 9 项豁免而显著偏低。
  const screenKeys = rows.filter(r => r.kind === 'screen').map(r => r.key);
  const perSymbol = symbols.map(s => {
    let judged = 0; let na = 0; let notScreened = 0;
    for (const k of screenKeys) {
      const c = (rows.find(r => r.key === k).cells[s]);
      if (c === '✓' || c === '✗') judged++;
      else if (c === '—') na++;
      else if (c === '-') notScreened++;
    }
    return {
      symbol: s,
      status: statusOf[s],
      screenTotal: screenKeys.length,
      judged, na, notScreened,
      coveragePct: screenKeys.length ? Math.round((judged / screenKeys.length) * 100) : 0,
    };
  });

  // 未接入项矩阵（unavailable）—— 这是「缺口分级」的原始数据
  const gapOrder = [];
  const gapInfo = {};
  const gapCells = new Map();
  for (const r of ok) {
    for (const g of (r.valueTrap.unavailable || [])) {
      if (!g || !g.key) continue;
      if (!gapInfo[g.key]) {
        gapOrder.push(g.key);
        gapInfo[g.key] = { what: g.what || g.key, why: g.why || '', severity: g.severity || 'blocking' };
        gapCells.set(g.key, {});
      }
      gapCells.get(g.key)[r.symbol] = g.severity || 'blocking';
    }
  }
  const gaps = gapOrder.map(key => ({
    key,
    ...gapInfo[key],
    hitIn: symbols.filter(s => gapCells.get(key)[s]),
    hitCount: symbols.filter(s => gapCells.get(key)[s]).length,
  }));

  return { symbols, rows, gaps, perSymbol, screenKeys, okCount: ok.length };
}

// ─────────────────────────────────────────────────────────────
// 3. 分布统计（纯函数，自检覆盖）—— 只呈现分布，不下结论
// ─────────────────────────────────────────────────────────────
/**
 * 分布统计（纯函数）。**分母基准 = 进入排雷的样本数**，不是全部样本数。
 * 原因：门禁未通过的股票根本没跑排雷（引擎在 lowValuationGate 后直接 return），
 * 把它们算进分母会把「有效样本 2 只里 2 只通过」显示成「8 只里 2 只通过」，
 * 让人误以为覆盖充分 —— 这是最典型的假阴性来源。
 */
function analyzeRows(rows, sampleSize, screenedCount) {
  const base = (Number.isFinite(screenedCount) && screenedCount > 0) ? screenedCount : sampleSize;
  const screenRows = rows.filter(r => r.kind === 'screen');
  // 「被测过」= 至少有一只真的给出了通过或未通过；全是「不适用/未返回」的不算被测过。
  const testedRows = screenRows.filter(r => r.passedCount + r.failedCount > 0);
  // 「覆盖不足」= 半数及以上**有效样本**是不适用。这类判据即使零触发，也不能当作「测过且没问题」。
  const isMostlyNa = (r) => base > 0 && r.naCount >= Math.ceil(base / 2);
  const zeroHit = testedRows.filter(r => r.failedCount === 0 && !isMostlyNa(r));
  const singleHit = screenRows.filter(r => r.failedCount === 1);
  const broadHit = screenRows.filter(r => r.failedCount >= Math.max(2, Math.ceil(base * 0.6)));
  const mostlyNa = screenRows.filter(isMostlyNa);
  const fullNa = screenRows.filter(r => r.naCount === base && base > 0);
  return {
    sampleSize,
    screenedCount: base,
    screenedOutCount: Math.max(0, sampleSize - base),
    screenJudgeCount: screenRows.length,
    testedJudgeCount: testedRows.length,
    zeroHit: zeroHit.map(r => ({ key: r.key, label: r.label, passedCount: r.passedCount, base })),
    singleHit: singleHit.map(r => ({ key: r.key, label: r.label, symbol: r.failedIn[0], base })),
    broadHit: broadHit.map(r => ({ key: r.key, label: r.label, count: r.failedCount, base })),
    mostlyNa: mostlyNa.map(r => ({ key: r.key, label: r.label, naCount: r.naCount, base })),
    allNa: fullNa.map(r => ({ key: r.key, label: r.label })),
  };
}

// ─────────────────────────────────────────────────────────────
// 4. 渲染（纯函数，自检覆盖）
// ─────────────────────────────────────────────────────────────
function renderText(matrix, records) {
  const { symbols, rows, gaps, perSymbol, screenKeys } = matrix;
  const COL = 7;
  const lines = [];

  const judgeW = Math.max(
    30,
    ...rows.map(r => dw(r.key) + 2),
  );

  lines.push('');
  lines.push('===== 判据 × 样本 触发矩阵 =====');
  lines.push('图例：✓ 通过   ✗ 未通过（触发）   — 不适用/仅参考   · 进入排雷但未返回该判据   - 门禁未通过，整体未进入排雷');
  lines.push('');
  lines.push(padW('判据（字段名）', judgeW) + symbols.map(s => padW(s, COL)).join('') + '  通过  未通过  类别');
  lines.push('-'.repeat(judgeW + COL * symbols.length + 20));
  for (const r of rows) {
    const kindLabel = r.kind === 'gate' ? '门禁' : r.kind === 'reference' ? '参考' : '排雷';
    lines.push(
      padW(r.key, judgeW)
      + symbols.map(s => padW(r.cells[s] || '·', COL)).join('')
      + '  ' + padW(String(r.passedCount), 6)
      + padW(String(r.failedCount), 8)
      + kindLabel,
    );
  }

  // 门禁判据的「未通过」含义是「没命中低估值」，与排雷判据的「风险触发」完全不同，
  // 必须在表下单独解释，否则同一栏位的数字会被横向误读。
  lines.push('');
  lines.push('注：门禁类判据的「未通过」= 该维度不满足低估值条件（不是风险信号）；排雷类的「未通过」= 触发扣分或硬否决。');
  lines.push('    「—」为金融/公用事业豁免或不参与判定的参考项；「-」表示该股门禁未过，引擎根本没进入排雷流程。');

  lines.push('');
  lines.push('===== 每股检验广度（这只股票实际被多少条排雷判据检验过）=====');
  lines.push(padW('股票', 8) + padW('状态', 22) + padW('有效判据', 12) + padW('不适用', 10) + padW('未进入排雷', 12) + '覆盖率');
  lines.push('-'.repeat(72));
  for (const p of perSymbol) {
    lines.push(
      padW(p.symbol, 8) + padW(p.status || '?', 22)
      + padW(`${p.judged}/${p.screenTotal}`, 12)
      + padW(String(p.na), 10)
      + padW(String(p.notScreened), 12)
      + `${p.coveragePct}%`,
    );
  }
  lines.push(`排雷类判据总数：${screenKeys.length} 条（不含门禁与参考项）`);
  lines.push('覆盖率高 ≠ 结论更可信：它只说明「测了几条」，不说明「测得对不对」。');

  lines.push('');
  lines.push('===== 结论归因：每只股票由谁决定 =====');
  for (const r of records) {
    if (r.error) { lines.push(`${r.symbol}  ${r.name || ''}  取数失败：${r.error}`); continue; }
    const vt = r.valueTrap || {};
    const hv = (vt.hardVetoes || []).map(x => x.key).join(',') || '-';
    const dd = (vt.deductions || []).map(x => `${x.key}${x.weight ? '(权重' + x.weight + ')' : ''}`).join(',') || '-';
    lines.push(`${padW(r.symbol, 8)}${padW(r.name || '', 10)}${padW(vt.status || '?', 22)}硬否决[${hv}]  扣分[${dd}]`);
    if (vt.decision) lines.push(`${' '.repeat(18)}门禁：${vt.decision}`);
  }

  lines.push('');
  lines.push('===== 未接入项（缺口分级）=====');
  lines.push(padW('缺口', 34) + padW('级别', 12) + '命中样本数');
  lines.push('-'.repeat(60));
  for (const g of gaps) {
    lines.push(padW(g.key, 34) + padW(g.severity, 12) + `${g.hitCount}/${symbols.length}    ${g.what}`);
  }
  const blocking = gaps.filter(g => g.severity === 'blocking');
  lines.push('');
  lines.push(`其中 blocking（影响本次判定）${blocking.length} 项${blocking.length ? '：' + blocking.map(g => g.key).join('、') : '（本次样本无）'}`);
  lines.push('uncovered = 扩展指标未接入（不参与判定）；blocking = 影响判定但缺数据（须排查）。');

  return lines.join('\n');
}

function renderAnalysis(analysis, sampleSize) {
  const L = [];
  const base = analysis.screenedCount || sampleSize;
  L.push('');
  L.push('===== 分布统计（只呈现分布，不下结论）=====');
  L.push(`全部样本 ${sampleSize} 只 → 进入排雷 ${base} 只（另 ${analysis.screenedOutCount} 只门禁未通过，未进入排雷，不计入下列分母）`);
  L.push(`排雷类判据：${analysis.screenJudgeCount} 条    其中至少测过一次：${analysis.testedJudgeCount} 条`);
  L.push('');
  L.push(`【测过且有效样本内零触发】${analysis.zeroHit.length} 条 —— 不等于死判据，可能这 ${base} 只本来没有该问题，需扩样本才能定论`);
  for (const x of analysis.zeroHit) L.push(`  · ${x.key}（${x.label}）  通过 ${x.passedCount}/${base}`);
  L.push('');
  L.push(`【仅 1 只触发】${analysis.singleHit.length} 条 —— 不等于过拟合，需人工复核该股是否确有此特征`);
  for (const x of analysis.singleHit) L.push(`  · ${x.key}（${x.label}）  → ${x.symbol}`);
  L.push('');
  L.push(`【多数有效样本触发】${analysis.broadHit.length} 条 —— 不等于过宽，需与行业基线对照`);
  for (const x of analysis.broadHit) L.push(`  · ${x.key}（${x.label}）  ${x.count}/${base} 只`);
  L.push('');
  L.push(`【覆盖不足·半数以上有效样本不适用】${analysis.mostlyNa.length} 条 —— 这些判据在样本里基本没被检验，零触发不代表没问题`);
  for (const x of analysis.mostlyNa) L.push(`  · ${x.key}（${x.label}）  不适用 ${x.naCount}/${base}`);
  L.push('');
  L.push(`【全样本不适用】${analysis.allNa.length} 条 —— 金融企业豁免项会落在这里，属预期`);
  for (const x of analysis.allNa) L.push(`  · ${x.key}（${x.label}）`);
  return L.join('\n');
}

// ─────────────────────────────────────────────────────────────
// 5. HTTP 只读取数
// ─────────────────────────────────────────────────────────────
function getJson(pathname, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: HOST, port: PORT, path: pathname, timeout: timeoutMs }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { buf += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}：${buf.slice(0, 120)}`));
          return;
        }
        try { resolve(JSON.parse(buf)); }
        catch (e) { reject(new Error(`返回非 JSON：${buf.slice(0, 120)}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`超时 ${timeoutMs}ms`)));
    req.on('error', (e) => reject(e));
  });
}

// ─────────────────────────────────────────────────────────────
// 6. 自检（纯函数断言，零网络）
// ─────────────────────────────────────────────────────────────
function selftest() {
  let pass = 0; let fail = 0;
  const ok = (cond, msg) => { if (cond) { pass++; console.log('  ✓ ' + msg); } else { fail++; console.log('  ✗ ' + msg); } };

  console.log('\n§1 判据分类');
  ok(classifyJudge('pe_percentile') === 'gate', 'pe_percentile 归门禁');
  ok(classifyJudge('cyclical_roe') === 'gate', 'cyclical_roe 归门禁');
  ok(classifyJudge('payout_ratio') === 'screen', 'payout_ratio 归排雷');
  ok(classifyJudge('ncfo_single') === 'reference', 'ncfo_single 归参考（不参与判定）');
  ok(classifyJudge('unknown_judge') === 'screen', '未知判据默认归排雷（不漏计）');

  console.log('\n§2 单元格语义');
  ok(cellOf({ passed: true }) === '✓', 'passed=true → ✓');
  ok(cellOf({ passed: false }) === '✗', 'passed=false → ✗');
  ok(cellOf({ passed: null }) === '—', 'passed=null → —（不适用/仅参考）');
  ok(cellOf(undefined) === '·', '缺该判据 → ·（区别于不适用）');

  console.log('\n§3 矩阵构建');
  const recs = [
    { symbol: 'A', name: '甲', status: 'TRAP_SUSPECT', decision: 'd1', valueTrap: {
      evidence: [
        { key: 'pb_percentile', label: 'PB 分位', passed: true },
        { key: 'payout_ratio', label: '股利支付率', passed: false },
        { key: 'cash_received_ratio', label: '收现比', passed: null },
      ],
      hardVetoes: [], deductions: [{ key: 'PAYOUT_HIGH' }],
      unavailable: [{ key: 'roce_wacc', what: 'ROCE', severity: 'uncovered' }] } },
    { symbol: 'B', name: '乙', status: 'TRUE_UNDERVALUATION', decision: 'd2', valueTrap: {
      evidence: [
        { key: 'pb_percentile', label: 'PB 分位', passed: false },
        { key: 'payout_ratio', label: '股利支付率', passed: true },
        { key: 'cash_received_ratio', label: '收现比', passed: true },
      ],
      hardVetoes: [{ key: 'NCFO_LOW' }], deductions: [],
      unavailable: [{ key: 'roce_wacc', what: 'ROCE', severity: 'uncovered' }] } },
  ];
  const m = buildMatrix(recs);
  ok(m.symbols.length === 2, '两只样本进入矩阵');
  ok(m.rows.length === 3, '判据全集去重后 3 条');
  ok(m.rows[0].key === 'pb_percentile', '判据顺序按首次出现保留');
  ok(m.rows[0].kind === 'gate', '门禁判据被正确分类');
  ok(m.rows.find(r => r.key === 'payout_ratio').failedCount === 1, 'payout_ratio 仅 1 只未通过');
  ok(m.rows.find(r => r.key === 'cash_received_ratio').naCount === 1, '不适用计数正确');
  ok(m.rows.find(r => r.key === 'pb_percentile').cells.A === '✓', '单元格按股票归位');
  ok(m.gaps.length === 1 && m.gaps[0].hitCount === 2, '未接入项按股票命中计数');
  ok(m.gaps[0].severity === 'uncovered', '缺口级别透传');
  ok(m.perSymbol.length === 2, '每股检验广度按样本数输出');
  ok(m.perSymbol[0].judged === 1, '甲的有效判据数 = 1（不适用不计入）');
  ok(m.perSymbol[0].na === 1, '甲的不适用计数 = 1');
  ok(m.screenKeys.length === 2, '排雷类判据全集不含门禁');

  console.log('\n§3b 门禁未通过 vs 进入排雷未返回');
  const mNA = buildMatrix([
    { symbol: 'A', name: '甲', status: 'NOT_APPLICABLE', valueTrap: {
      evidence: [{ key: 'pb_percentile', label: 'PB 分位', passed: false }], unavailable: [] } },
    { symbol: 'B', name: '乙', status: 'TRAP_SUSPECT', valueTrap: {
      evidence: [{ key: 'pb_percentile', label: 'PB 分位', passed: true },
        { key: 'payout_ratio', label: '股利支付率', passed: false }], unavailable: [] } },
  ]);
  const pr = mNA.rows.find(r => r.key === 'payout_ratio');
  ok(pr.cells.A === '-', '门禁未通过 → -（区别于未返回 ·）');
  ok(pr.notScreenedCount === 1 && pr.absentCount === 0, '- 计入 notScreened，不计入 absent');
  ok(mNA.perSymbol[0].notScreened === 1, '甲：未进入排雷被单独计数');
  ok(mNA.perSymbol[1].judged === 1, '乙：进入排雷，有效判据 1 项');
  ok(mNA.perSymbol[0].coveragePct === 0, '门禁未过的股票覆盖率 0%');

  console.log('\n§4 分布统计');
  const an = analyzeRows(m.rows, 2);
  ok(an.screenJudgeCount === 2, '排雷判据数 = 2（不含门禁）');
  ok(an.singleHit.length === 1 && an.singleHit[0].key === 'payout_ratio', '仅 1 只触发被识别');
  // cash_received_ratio：A 不适用、B 通过 → 半数样本没检验 → 归「覆盖不足」，不算「测过且零触发」
  ok(an.zeroHit.length === 0, '半数不适用者不得计入「测过且零触发」');
  ok(an.mostlyNa.length === 1 && an.mostlyNa[0].key === 'cash_received_ratio', '半数不适用被单列为「覆盖不足」');
  ok(an.testedJudgeCount === 2, '「至少测过一次」计 2 条（含覆盖不足的 cash_received_ratio）');
  const m2 = buildMatrix([
    { symbol: 'A', name: '甲', valueTrap: { evidence: [{ key: 'x', passed: true }], unavailable: [] } },
    { symbol: 'B', name: '乙', valueTrap: { evidence: [{ key: 'x', passed: true }], unavailable: [] } },
    { symbol: 'C', name: '丙', valueTrap: { evidence: [{ key: 'x', passed: true }], unavailable: [] } },
  ]);
  ok(analyzeRows(m2.rows, 3).zeroHit.length === 1, '零触发判据被识别（3 只全通过）');
  ok(analyzeRows(m2.rows, 3).zeroHit[0].passedCount === 3, '零触发项带通过数，便于人工复核');

  console.log('\n§4b 分母基准 = 进入排雷的样本数');
  // 真实引擎里 NOT_APPLICABLE 的股票只返回门禁判据，不会有排雷判据的 ✗ —— 样本按此构造。
  const mBase = buildMatrix([
    { symbol: 'A', name: '甲', status: 'TRUE_UNDERVALUATION', valueTrap: {
      evidence: [{ key: 'k1', passed: true }, { key: 'k3', passed: true }], unavailable: [] } },
    { symbol: 'B', name: '乙', status: 'TRUE_UNDERVALUATION', valueTrap: {
      evidence: [{ key: 'k1', passed: true }, { key: 'k3', passed: null }], unavailable: [] } },
    { symbol: 'C', name: '丙', status: 'NOT_APPLICABLE', valueTrap: {
      evidence: [{ key: 'pe_percentile', passed: false }], unavailable: [] } },
    { symbol: 'D', name: '丁', status: 'NOT_APPLICABLE', valueTrap: {
      evidence: [{ key: 'pe_percentile', passed: false }], unavailable: [] } },
  ]);
  const anBase = analyzeRows(mBase.rows, 4, 2);
  ok(anBase.screenedCount === 2, '进入排雷样本数 = 2（另 2 只门禁未过）');
  ok(anBase.screenedOutCount === 2, '门禁未过样本数被单列');
  ok(anBase.zeroHit.some(x => x.key === 'k1'), 'k1 在 2 只有效样本上全通过 → 零触发');
  ok(anBase.zeroHit.every(x => x.base === 2), '零触发的分母是有效样本数 2，不是 4');
  ok(anBase.mostlyNa.some(x => x.key === 'k3'), 'k3 有 1/2 有效样本不适用 → 覆盖不足');
  ok(!anBase.zeroHit.some(x => x.key === 'k3'), '覆盖不足者不得同时算作零触发');
  // 反证：若把门禁未过的 2 只也算进分母（base=4），k3 的 1/4 不适用就不够「半数」，
  // 会被误判为「测过且零触发」。此断言锁死分母口径，防止后续改回。
  ok(analyzeRows(mBase.rows, 4, 4).zeroHit.some(x => x.key === 'k3'), '反证：分母若误用 4，k3 会被误判为零触发（证明分母必须用有效样本数）');

  console.log('\n§5 全不适用与宽容读');
  const m3 = buildMatrix([
    { symbol: 'A', name: '甲', valueTrap: { evidence: [{ key: 'k', passed: null }], unavailable: [] } },
    { symbol: 'B', name: '乙', valueTrap: { evidence: [{ key: 'k', passed: null }], unavailable: [] } },
  ]);
  ok(analyzeRows(m3.rows, 2).allNa.length === 1, '全样本不适用（金融豁免）被单独统计');
  ok(m3.rows[0].failedCount === 0, '不适用不计入未通过数（避免误读为风险）');

  console.log('\n§6 渲染不抛异常');
  const txt = renderText(m, recs);
  ok(/判据 × 样本 触发矩阵/.test(txt), '标题存在');
  ok(/门禁|排雷/.test(txt), '类别标注存在');
  ok(/结论归因/.test(txt), '结论归因段落存在');
  ok(/未接入项/.test(txt), '缺口段落存在');
  ok(/每股检验广度/.test(txt), '每股检验广度段落存在');
  ok(/门禁类判据的「未通过」/.test(txt), '门禁与排雷的未通过语义已区分说明');
  ok(/覆盖率高 ≠ 结论更可信/.test(txt), '覆盖率不被当作可信度');
  ok(renderAnalysis(an, 2).includes('测过且有效样本内零触发'), '分布统计段落存在');
  ok(/进入排雷 2 只/.test(renderAnalysis(an, 2)), '分布统计显式写明进入排雷的样本数');
  ok(renderAnalysis(an, 2).includes('覆盖不足'), '覆盖不足段落存在');

  console.log('\n§7 显示宽度对齐');
  ok(dw('abc') === 3, 'ASCII 宽 3');
  ok(dw('判据') === 4, '中文按 2 列计');
  ok(padW('判据', 6) === '判据  ', '中文补齐到 6 列');

  console.log(`\n===== 自检：${pass} 通过 / ${fail} 失败 =====\n`);
  return fail === 0;
}

// ─────────────────────────────────────────────────────────────
// 7. 主流程
// ─────────────────────────────────────────────────────────────
async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) {
    process.exit(selftest() ? 0 : 1);
  }
  const dry = argv.includes('--dry');
  const symArg = argv.find(a => a.startsWith('--symbols='));

  let symbols;
  if (symArg) {
    symbols = symArg.split('=')[1].split(',').map(s => s.trim()).filter(Boolean);
  } else {
    const wlPath = path.join(ROOT, 'data', 'watchlist.json');
    if (!fs.existsSync(wlPath)) {
      console.error(`✗ 找不到自选股清单 ${wlPath}；可用 --symbols=代码1,代码2 指定`);
      process.exit(1);
    }
    const wl = JSON.parse(fs.readFileSync(wlPath, 'utf8'));
    const list = Array.isArray(wl) ? wl : (wl.list || wl.symbols || []);
    symbols = list.map(x => (typeof x === 'string' ? x : (x.symbol || x.code))).filter(Boolean);
  }
  if (!symbols.length) { console.error('✗ 样本为空'); process.exit(1); }

  // 前置：服务可用性（不可用就明确报错，不静默降级成空矩阵）
  let health;
  try {
    health = await getJson('/api/health', 8000);
  } catch (e) {
    console.error(`✗ 本地服务不可用（${HOST}:${PORT} /api/health）：${e.message}`);
    console.error('  本脚本走只读接口取数，需先启动服务：node server.js');
    process.exit(1);
  }
  console.log(`服务在线 · 版本 ${health.version || health.appVersion || '?'} · 样本 ${symbols.length} 只`);

  const records = [];
  for (const sym of symbols) {
    const t0 = Date.now();
    try {
      const d = await getJson(`/api/analysis/${encodeURIComponent(sym)}`, REQ_TIMEOUT_MS);
      const vt = d && d.valueTrap;
      if (!vt) throw new Error('接口未返回 valueTrap 字段');
      records.push({
        symbol: sym,
        name: (d.quote && (d.quote.name || d.quote.stockName)) || '',
        status: vt.status || '',
        decision: vt.decision || '',
        valueTrap: vt,
        elapsedMs: Date.now() - t0,
      });
      console.log(`  ${sym} ${(vt.status || '?').padEnd(20)} ${Date.now() - t0}ms`);
    } catch (e) {
      records.push({ symbol: sym, name: '', error: e.message, elapsedMs: Date.now() - t0 });
      console.log(`  ${sym} 取数失败：${e.message}`);
    }
  }

  const matrix = buildMatrix(records);
  if (!matrix.symbols.length) {
    console.error('✗ 全部样本取数失败，未生成矩阵');
    process.exit(1);
  }
  // 分母基准：只算真正进入排雷的股票（门禁未过的不参与判据检验）
  const screenedCount = matrix.perSymbol.filter(p => p.status !== 'NOT_APPLICABLE').length;
  const analysis = analyzeRows(matrix.rows, matrix.symbols.length, screenedCount);

  const text = renderText(matrix, records) + '\n' + renderAnalysis(analysis, matrix.symbols.length);
  console.log(text);

  if (dry) { console.log('\n(--dry：未落盘)'); return; }

  const today = new Date();
  const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
  const outPath = path.join(OUT_DIR, `matrix-${stamp}.json`);
  const payload = {
    generatedAt: new Date().toISOString(),
    script: 'scripts/audit_judge_matrix.js',
    taskCard: '#064-D',
    note: '只读观测：不修改判定逻辑；分布统计只呈现分布，结论由人判断',
    server: { host: HOST, port: PORT, version: health.version || health.appVersion || null },
    sample: {
      count: matrix.symbols.length,
      symbols: matrix.symbols,
      screenedCount,
      screenedOutCount: matrix.symbols.length - screenedCount,
      note: 'screenedCount = 进入排雷的股票数；门禁未通过的不参与判据检验，不计入统计分母',
    },
    conclusionBoundary: [
      '样本内零触发 ≠ 死判据（可能样本本身无该问题）',
      '仅 1 只触发 ≠ 过拟合（需人工复核该股）',
      '多数触发 ≠ 过宽（需行业基线对照）',
      '统计分母 = 进入排雷的样本数，不是全部样本数',
    ],
    rows: matrix.rows.map(r => ({
      key: r.key, label: r.label, kind: r.kind,
      cells: r.cells,
      failedCount: r.failedCount, passedCount: r.passedCount,
      naCount: r.naCount, absentCount: r.absentCount,
      failedIn: r.failedIn,
    })),
    gaps: matrix.gaps,
    perSymbol: matrix.perSymbol,
    analysis,
    statuses: records.map(r => ({
      symbol: r.symbol, name: r.name,
      status: r.error ? 'ERROR' : r.status,
      decision: r.decision || null,
      hardVetoes: r.error ? [] : (r.valueTrap.hardVetoes || []).map(x => x.key),
      deductions: r.error ? [] : (r.valueTrap.deductions || []).map(x => x.key),
      error: r.error || null,
      elapsedMs: r.elapsedMs,
    })),
    textSnapshot: text,
  };
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
  console.log(`\n已落盘：${path.relative(ROOT, outPath)}`);
}

if (require.main === module) {
  main().catch(e => { console.error('✗ 运行失败：', e && e.message); process.exit(1); });
}

module.exports = { classifyJudge, cellOf, buildMatrix, analyzeRows, renderText, renderAnalysis, GATE_KEYS, REFERENCE_KEYS };
