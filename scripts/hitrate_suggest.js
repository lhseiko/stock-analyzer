/**
 * scripts/hitrate_suggest.js — 命中率建议表（只出建议，不改权重）
 * 用法：node scripts/hitrate_suggest.js
 * 产出：data/hitrate-suggest/hitrate-<date>.json
 * 8 只默认股票 × 30 日技术面方向判断准确率
 * 约束：只读 sameDayJudgment / techFaceJudgment 模块，不修改任何因子权重
 */
'use strict';

const fs = require('fs');
const path = require('path');

function main() {
  const eightStocks = [
    // [4-0 O3] 2026-12-04 样本池扩：从 sameDay 30 日窗口内有 ≥20 样本的 6 只里抽 3 只替换原先无记录的票
    //   （sameDay.getAllRecords 30 日窗口实证：600460/600909/601318/603288/688289/000783/000902 均满 22 样本；
    //    权威写者仍为 lib/sameDayJudgment.js:109，未改 judgment 数据，仅换观察票）
    { code: '600460', name: '蓝思科技' },
    { code: '601318', name: '中国平安' },
    { code: '600909', name: '华安证券' },
    { code: '002415', name: '海康威视' },
    { code: '000783', name: '长江证券' },
    { code: '000001', name: '平安银行' },
    { code: '601888', name: '中国中免' },
    { code: '300750', name: '宁德时代' },
  ];

  let sameDayJ, techFace;
  try { sameDayJ = require('../lib/sameDayJudgment'); } catch (_) { void _; }
  try { techFace = require('../lib/techFaceJudgment'); } catch (_) { void _; }

  // 30 日窗口：按记录日期（date / referenceDate / baseDate 任一兜底）过滤，不含今日（今天的判断还没结算）
  const WINDOW_DAYS = 30;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const windowStart = new Date(today.getTime() - WINDOW_DAYS * 24 * 3600 * 1000);
  const fmt = (d) => d.toISOString().slice(0, 10);
  const inWindow = (rec) => {
    const ds = rec && (rec.date || rec.referenceDate || rec.baseDate || rec.targetDate);
    if (!ds) return false;
    const d = new Date(String(ds).slice(0, 10) + 'T00:00:00');
    return d >= windowStart && d < today;
  };

  const rows = eightStocks.map(s => {
    const sym = s.code;
    const out = { symbol: sym, name: s.name, sameDayAccuracy: null, techFaceAccuracy: null, note: null };

    // ── sameDayJudgment：传 records 数组（脚本之前传 sym 字符串，必崩） ──
    if (sameDayJ) {
      try {
        const allRecords = sameDayJ.getAllRecords ? sameDayJ.getAllRecords() : [];
        const bySym = allRecords.filter(r => r.symbol === sym);
        const winRecs = bySym.filter(inWindow);
        if (winRecs.length > 0) {
          const acc = sameDayJ.computeAccuracy(winRecs);
          out.sameDayAccuracy = {
            hitRate: acc && acc.accuracy != null ? acc.accuracy : null,   // 真实字段 accuracy(%)
            total: acc && acc.settledCount != null ? acc.settledCount : 0,
            hits: acc && acc.correct != null ? acc.correct : 0,
            windowStart: fmt(windowStart),
            windowEnd: fmt(today),
            windowSampleCount: winRecs.length,
          };
        }
      } catch (e) { void e; }
    }

    // ── techFaceJudgment：按其真实返回字段 accuracy / settledCount / correct ──
    if (techFace) {
      try {
        const allRecs = techFace.readAll ? techFace.readAll(sym) : [];
        const winRecs = allRecs.filter(inWindow);
        if (winRecs.length > 0) {
          const acc = techFace.computeAccuracy(sym, winRecs);
          out.techFaceAccuracy = {
            hitRate: acc && acc.accuracy != null ? acc.accuracy : null,
            total: acc && acc.settledCount != null ? acc.settledCount : 0,
            hits: acc && acc.correct != null ? acc.correct : 0,
            windowStart: fmt(windowStart),
            windowEnd: fmt(today),
            windowSampleCount: winRecs.length,
          };
        }
      } catch (e) { void e; }
    }

    // 无数据 → 显式文字（验收 R1 硬约束：禁止 {} / NaN / undefined）
    if (!out.sameDayAccuracy && !out.techFaceAccuracy) {
      out.note = '无历史判断记录';
    }
    return out;
  });

  const isoDate = fmt(new Date()); // 复用上面的 fmt，避免 today 同名
  const out = {
    generatedAt: new Date().toISOString(),
    caliber: '20261203d',
    suggestionOnly: true,           // [D3 显式声明] 只出建议，不改权重
    constraint: '不改任何因子权重 / 不自动调整模型策略 / 仅作为人工参考',
    rows,
    window: { start: fmt(windowStart), end: fmt(today), days: WINDOW_DAYS },
  };

  const dir = path.join(__dirname, '..', 'data', 'hitrate-suggest');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { void _; }
  const outPath = path.join(dir, `hitrate-${isoDate}.json`);
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8');

  // 控制台摘要（不再出现 NaN% / undefined日）
  console.log(`\n=== 命中率建议表（${isoDate} · 30 日窗口 ${fmt(windowStart)} ~ ${fmt(today)}）===`);
  console.log(`约束：只出建议，不改权重 / 共 ${rows.length} 只股票`);
  console.log('-'.repeat(72));
  for (const r of rows) {
    const sd = r.sameDayAccuracy
      ? `${r.sameDayAccuracy.hitRate != null ? r.sameDayAccuracy.hitRate + '%' : 'N/A'}(${r.sameDayAccuracy.total}日/${r.sameDayAccuracy.windowSampleCount}样本)`
      : 'N/A';
    const tf = r.techFaceAccuracy
      ? `${r.techFaceAccuracy.hitRate != null ? r.techFaceAccuracy.hitRate + '%' : 'N/A'}(${r.techFaceAccuracy.total}日/${r.techFaceAccuracy.windowSampleCount}样本)`
      : 'N/A';
    console.log(`${r.symbol} ${r.name.padEnd(6)} 同日: ${sd.padEnd(28)} 技术面: ${tf}`);
    if (r.note) console.log(`  ⚠ ${r.note}`);
  }
  console.log(`\n输出: ${outPath}`);
  console.log(`\n⚠ 本表只读，不修改任何因子权重或模型策略。\n`);
}

main();
